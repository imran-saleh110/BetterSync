import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import test from 'node:test';
import { build } from 'esbuild';

await build({
	entryPoints: ['tests/plugin-entry.mjs'],
	outfile: 'tests/.build/plugin.js',
	format: 'esm',
	platform: 'node',
	bundle: true,
	alias: { obsidian: './tests/obsidian-stub.mjs' },
	logLevel: 'silent',
});

const requests = [];
let requestHandler = null;
const TEST_SITE = 'test-site';
const deviceHeadName = (site = TEST_SITE) => `bettersync/.bettersync-head/${site}.json`;
const listCount = (prefix) => requests.filter((request) => {
	if (!request.url.includes('b2_list_file_names')) return false;
	try {
		return JSON.parse(request.body).prefix === prefix;
	} catch {
		return false;
	}
}).length;
const hashOf = (text) => createHash('sha1').update(text).digest('hex');

const isHeadRequest = (options) => options.url.includes('.bettersync-head/')
	|| decodeURIComponent(options.headers['X-Bz-File-Name'] ?? '').includes('.bettersync-head/');

const setRequestHandler = (handler) => {
	requestHandler = handler?.handlesHead ? handler : async (options) => {
		if (isHeadRequest(options)) return { status: 200, json: {} };
		if (!handler?.handlesUpload) {
			if (options.url === 'https://api.example/b2api/v3/b2_get_upload_url') {
				return { status: 200, json: { uploadUrl: 'https://upload.example', authorizationToken: 'upload-token' } };
			}
			if (options.url === 'https://upload.example' && isHeadRequest(options)) {
				return { status: 200, json: {} };
			}
		}
		return handler(options);
	};
	requests.length = 0;
};

https.request = (url, optionsOrCallback, maybeCallback) => {
	const options = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback;
	const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
	const target = typeof url === 'string' ? url : `${url.protocol}//${url.host}${url.pathname}${url.search}`;
	const request = new EventEmitter();
	const bodyChunks = [];
	request.write = (chunk) => bodyChunks.push(chunk);
	request.end = async () => {
		if (!requestHandler) throw new Error('No request handler configured');
		const buffer = Buffer.concat(bodyChunks);
		const body = buffer.toString();
		const entry = {
			url: target,
			method: options.method ?? 'GET',
			headers: options.headers ?? {},
			body,
			buffer,
		};
		if (!isHeadRequest(entry)) requests.push(entry);
		const result = await requestHandler(entry);
		const response = new EventEmitter();
		response.statusCode = result.status;
		callback(response);
		queueMicrotask(() => {
			const payload = result.arrayBuffer
				? Buffer.from(result.arrayBuffer)
				: Buffer.from(JSON.stringify(result.json ?? {}));
			response.emit('data', payload);
			response.emit('end');
		});
	};
	return request;
};

await build({
	entryPoints: ['src/crdt.ts'],
	outfile: 'tests/.build/crdt-for-plugin.js',
	format: 'esm',
	platform: 'node',
	bundle: true,
	logLevel: 'silent',
});

const { createDoc, applyLocalText, serializeDoc, renderText } =
	await import('./.build/crdt-for-plugin.js');

const { BetterSyncPlugin, notices, TFile, makeApp, makeManifest, VIEW_TYPE_BETTERSYNC } =
	await import('./.build/plugin.js');

const makePlugin = async (id = 'bettersync') => {
	const plugin = new BetterSyncPlugin(makeApp(), { ...makeManifest(), id });
	await plugin.onload();
	return plugin;
};

const text = (value) => new TextEncoder().encode(value).buffer;
const readText = (buffer) => new TextDecoder().decode(buffer);
const readBytes = (buffer) => Buffer.from(buffer);
const hashBytes = (buffer) => createHash('sha1').update(readBytes(buffer)).digest('hex');
const headWithManifest = (v, name, content) => JSON.stringify({
	v,
	files: { [`bettersync/${name}`]: { f: 'head-file-id', h: hashBytes(text(content)) } },
});
const toArrayBuffer = (value) => {
	const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
};

// A small in-memory B2 backend so two plugin instances can share one bucket.
const makeMemoryB2 = (initial = []) => {
	const files = new Map();
	let nextFileId = 1;
	for (const [name, content, id, blobHash] of initial) {
		files.set(name, {
			data: toArrayBuffer(content),
			fileId: `file-${nextFileId++}`,
			...(id ? { id } : {}),
			...(blobHash ? { blobHash } : {}),
		});
	}
	const authJson = {
		accountId: 'account-id',
		authorizationToken: 'auth-token',
		apiInfo: {
			storageApi: {
				apiUrl: 'https://api.example',
				downloadUrl: 'https://download.example',
				bucketId: 'bucket-id',
				bucketName: 'test-bucket',
			},
		},
	};
	const handler = async (options) => {
		if (options.url === 'https://api.backblazeb2.com/b2api/v3/b2_authorize_account') {
			return { status: 200, json: authJson };
		}
		if (options.url === 'https://api.example/b2api/v3/b2_list_file_names') {
			const { prefix = '' } = JSON.parse(options.body);
			const names = [...files.keys()].filter((name) => name.startsWith(prefix)).sort();
			const listed = await Promise.all(names.map(async (name) => {
				const entry = files.get(name);
				return {
					fileName: name,
					fileId: entry.fileId,
					contentSha1: hashBytes(entry.data),
					size: entry.data.byteLength,
					...((entry.id || entry.blobHash) ? {
						fileInfo: {
							...(entry.id ? { 'bettersync-id': entry.id } : {}),
							...(entry.blobHash ? { 'bettersync-blob': entry.blobHash } : {}),
						},
					} : {}),
				};
			}));
			return { status: 200, json: { files: listed } };
		}
		if (options.url === 'https://api.example/b2api/v3/b2_get_upload_url') {
			return {
				status: 200,
				json: { uploadUrl: 'https://upload.example', authorizationToken: 'upload-token' },
			};
		}
		if (options.url === 'https://upload.example') {
			const name = options.headers['X-Bz-File-Name'].split('/').map(decodeURIComponent).join('/');
			files.set(name, {
				data: toArrayBuffer(options.buffer ?? options.body),
				fileId: `file-${nextFileId++}`,
				...(options.headers['X-Bz-Info-betterSync-Id']
					? { id: options.headers['X-Bz-Info-betterSync-Id'] }
					: {}),
				...(options.headers['X-Bz-Info-betterSync-Blob']
					? { blobHash: options.headers['X-Bz-Info-betterSync-Blob'] }
					: {}),
			});
			return { status: 200, json: { fileId: 'file-id' } };
		}
		if (options.url.startsWith('https://download.example/file/test-bucket/')) {
			const encoded = options.url.slice('https://download.example/file/test-bucket/'.length);
			const name = encoded.split('/').map(decodeURIComponent).join('/');
			const entry = files.get(name);
			if (!entry) return { status: 404, json: {} };
			return { status: 200, arrayBuffer: entry.data };
		}
		if (options.url === 'https://api.example/b2api/v3/b2_delete_file_version') {
			const { fileName, fileId } = JSON.parse(options.body);
			if (files.get(fileName)?.fileId === fileId) files.delete(fileName);
			return { status: 200, json: {} };
		}
		throw new Error(`Unexpected request: ${options.url}`);
	};
	handler.handlesHead = true;
	handler.handlesUpload = true;
	return { files, handler };
};

const configurePlugin = (plugin, prefix = 'bettersync') => {
	plugin.settings.bucket = 'test-bucket';
	plugin.settings.keyId = 'key-id';
	plugin.settings.applicationKey = 'application-key';
	plugin.settings.prefix = prefix;
	plugin.settings.knownRemoteScope = 'test-bucket/bettersync';
	plugin.settings.syncedAt = 0;
};

test('plugin registers ribbon, command, view and settings on load', async () => {
	const plugin = await makePlugin();
	assert.equal(plugin.ribbonIcons.length, 1);
	assert.equal(plugin.commands.length, 5);
	assert.equal(plugin.commands[0].id, 'sync-now');
	assert.equal(plugin.commands[1].id, 'download-now');
	assert.equal(plugin.commands[2].id, 'show-sync-panel');
	assert.equal(plugin.commands[3].id, 'test-b2-connection');
	assert.equal(plugin.commands[4].id, 'compact-now');
	assert.equal(plugin.views[0].type, VIEW_TYPE_BETTERSYNC);
	assert.equal(plugin.settingTabs.length, 1);
	assert.equal(plugin.ribbonIcons[0].el.getAttribute('aria-label'), 'BetterSync: idle');
	assert.equal(plugin.app.workspace.rightLeaf.viewState.type, VIEW_TYPE_BETTERSYNC);
	assert.equal(plugin.app.workspace.rightLeaf.revealed, true);
});

test('sync panel shows color-coded status logs without bullets and can clear them', async () => {
	const plugin = await makePlugin('view-statuses');
	const view = plugin.app.workspace.rightLeaf.view;
	plugin.log('Uploaded: x.md');
	plugin.log('Downloaded: d.md');
	plugin.log('Failed to upload: y.md (boom)');
	plugin.log('Failed to download: e.md (bang)');
	plugin.log('Failed to write remote head (offline)');
	plugin.log('Renamed: old.md -> new.md');
	plugin.log('Deleted: z.md (remote delete) (conflict copy: z (conflict).md)');
	plugin.log('Reading remote file list');

	const items = view.logEl.children;
	assert.equal(view.logEl.tag, 'div');
	assert.ok(items.every((item) => item.tag === 'div'));
	assert.ok(items.every((item) => item.attrs.style.includes('margin-bottom')));
	assert.deepEqual(items.map((item) => item.children.map((span) => span.text).join('')), [
		'[SUCCESS] x.md uploaded',
		'[SUCCESS] d.md downloaded',
		'[FAILED] y.md failed to upload (boom)',
		'[FAILED] e.md failed to download (bang)',
		'[FAILED] Failed to write remote head (offline)',
		'[SUCCESS] old.md renamed to new.md',
		'[SUCCESS] z.md was deleted. there is a conflict copy.',
		'Reading remote file list',
	]);
	assert.ok(items[0].children[0].attrs.style.includes('4caf50'));
	assert.ok(items[2].children[0].attrs.style.includes('f44336'));
	assert.ok(items[4].children[0].attrs.style.includes('f44336'));

	const header = view.contentEl.children[0];
	assert.ok(header.attrs.style.includes('display: flex'));
	const clear = header.children.find((child) => child.text === 'Clear logs');
	assert.ok(clear);
	clear.listeners.click[0]();

	assert.deepEqual(plugin.logs, []);
	assert.equal(view.logEl.children.length, 0);
});

test('setSyncing changes the ribbon state and ignores redundant calls', async () => {
	const plugin = await makePlugin();
	const icon = plugin.ribbonIcons[0].el;

	plugin.setSyncing(true);
	assert.equal(icon.getAttribute('aria-label'), 'BetterSync: syncing');
	assert.equal(icon.getAttribute('data-sync-state'), 'syncing');
	assert.equal(icon.getAttribute('icon'), 'loader');

	plugin.setSyncing(true);
	assert.equal(icon.getAttribute('icon'), 'loader');

	plugin.setSyncing(false);
	assert.equal(icon.getAttribute('aria-label'), 'BetterSync: idle');
	assert.equal(icon.getAttribute('icon'), 'refresh-cw');
});

test('syncNow uploads changed files and skips unchanged ones', async () => {
	notices.length = 0;
	const helloHash = 'aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d';
	const worldHash = '7c211433f02071597741e6ff5a8ea34789abbf43';
	setRequestHandler(async (options) => {
		if (options.url === 'https://api.backblazeb2.com/b2api/v3/b2_authorize_account') {
			return {
				status: 200,
				json: {
					accountId: 'account-id',
					authorizationToken: 'auth-token',
					apiInfo: {
						storageApi: {
							apiUrl: 'https://api.example',
							downloadUrl: 'https://download.example',
							bucketId: 'bucket-id',
							bucketName: 'test-bucket',
						},
					},
				},
			};
		}
		if (options.url === 'https://api.example/b2api/v3/b2_list_file_names') {
			return {
				status: 200,
				json: { files: [{ fileName: 'bettersync/note.txt', fileId: 'note-file-id', contentSha1: helloHash, size: 5 }] },
			};
		}
		if (options.url === 'https://api.example/b2api/v3/b2_get_upload_url') {
			return {
				status: 200,
				json: { uploadUrl: 'https://upload.example', authorizationToken: 'upload-token' },
			};
		}
		if (options.url === 'https://upload.example') {
			return { status: 200, json: { fileId: 'file-id' } };
		}
		throw new Error(`Unexpected request: ${options.url}`);
	});

	const plugin = await makePlugin();
	plugin.settings.bucket = 'test-bucket';
	plugin.settings.keyId = 'key-id';
	plugin.settings.applicationKey = 'application-key';
	plugin.settings.prefix = 'bettersync';
	plugin.app.vault.files.push(
		{ path: 'note.txt', data: new TextEncoder().encode('hello').buffer },
		{ path: 'new.txt', data: new TextEncoder().encode('world').buffer },
	);

	await plugin.commands[0].callback();

	const uploadRequest = requests.find((request) => request.url === 'https://upload.example');
	assert.equal(requests.length, 6);
	assert.ok(requests.every((request) => request.headers.Authorization));
	assert.equal(uploadRequest.headers['X-Bz-File-Name'], 'bettersync%2Fnew.txt');
	assert.equal(uploadRequest.headers['X-Bz-Content-Sha1'], worldHash);
	assert.match(uploadRequest.headers['X-Bz-Info-betterSync-Id'], /^[0-9a-f-]{36}$/);
	assert.deepEqual(notices, ['BetterSync: Upload complete: 1 uploaded, 0 deleted, 1 unchanged, 0 failed']);
	assert.deepEqual(plugin.logs, [
		'Reading remote file list',
		'Remote file list: 1 files',
		'Preparing upload',
		'Uploading files',
		'Uploaded: new.txt',
		'Deleting removed files from B2',
		'Upload complete: 1 uploaded, 0 deleted, 1 unchanged, 0 failed',
	]);
	assert.deepEqual(plugin.settings.knownRemotePaths, ['note.txt', 'new.txt']);
	assert.equal(plugin.settings.knownRemoteScope, 'test-bucket/bettersync');
	assert.deepEqual(Object.keys(plugin.settings.fileIds).sort(), ['new.txt', 'note.txt']);
	assert.equal(plugin.settings.fileIds['new.txt'], uploadRequest.headers['X-Bz-Info-betterSync-Id']);
	assert.equal(Object.keys(plugin.settings.syncedHashes).length, 2);
	assert.equal(plugin.settings.syncedHashes[plugin.settings.fileIds['note.txt']], helloHash);
	assert.equal(plugin.settings.syncedHashes[plugin.settings.fileIds['new.txt']], worldHash);
	assert.equal(plugin.syncing, false);
	assert.equal(plugin.ribbonIcons[0].el.getAttribute('data-sync-state'), 'idle');

	setRequestHandler(null);
});

test('syncNow preserves the stable ID when a local file is renamed', async () => {
	notices.length = 0;
	const helloHash = 'aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d';
	const hello = new TextEncoder().encode('hello').buffer;

	setRequestHandler(async (options) => {
		if (options.url === 'https://api.backblazeb2.com/b2api/v3/b2_authorize_account') {
			return {
				status: 200,
				json: {
					accountId: 'account-id',
					authorizationToken: 'auth-token',
					apiInfo: {
						storageApi: {
							apiUrl: 'https://api.example',
							downloadUrl: 'https://download.example',
							bucketId: 'bucket-id',
							bucketName: 'test-bucket',
						},
					},
				},
			};
		}
		if (options.url === 'https://api.example/b2api/v3/b2_list_file_names') {
			return {
				status: 200,
				json: {
					files: [{ fileName: 'bettersync/old.txt', fileId: 'old-file-id', contentSha1: helloHash, size: 5 }],
				},
			};
		}
		if (options.url === 'https://api.example/b2api/v3/b2_get_upload_url') {
			return {
				status: 200,
				json: { uploadUrl: 'https://upload.example', authorizationToken: 'upload-token' },
			};
		}
		if (options.url === 'https://upload.example') {
			return { status: 200, json: { fileId: 'new-file-id' } };
		}
		if (options.url === 'https://api.example/b2api/v3/b2_delete_file_version') {
			return { status: 200, json: { fileId: 'old-file-id' } };
		}
		throw new Error(`Unexpected request: ${options.url}`);
	});

	const plugin = await makePlugin();
	plugin.settings.bucket = 'test-bucket';
	plugin.settings.keyId = 'key-id';
	plugin.settings.applicationKey = 'application-key';
	plugin.settings.prefix = 'bettersync';
	plugin.settings.knownRemotePaths = ['old.txt'];
	plugin.settings.knownRemoteScope = 'test-bucket/bettersync';
	plugin.settings.fileIds = { 'old.txt': 'stable-id' };
	plugin.settings.syncedAt = Date.now();
	const renamed = new TFile('new.txt', hello);
	renamed.stat.mtime = plugin.settings.syncedAt - 1_000;
	plugin.app.vault.files.push(renamed);

	await plugin.commands.find((entry) => entry.id === 'sync-now').callback();

	const uploadRequest = requests.find((request) => request.url === 'https://upload.example');
	const deleteRequest = requests.find((request) => request.url.endsWith('b2_delete_file_version'));
	assert.equal(uploadRequest.headers['X-Bz-Info-betterSync-Id'], 'stable-id');
	assert.deepEqual(JSON.parse(deleteRequest.body), { fileName: 'bettersync/old.txt', fileId: 'old-file-id' });
	assert.ok(plugin.logs.includes('Renamed: old.txt -> new.txt'));
	assert.deepEqual(notices, ['BetterSync: Upload complete: 1 uploaded, 1 deleted, 0 unchanged, 0 failed']);
	assert.deepEqual(plugin.settings.knownRemotePaths, ['new.txt']);
	assert.deepEqual(plugin.settings.fileIds, { 'new.txt': 'stable-id' });

	setRequestHandler(null);
});

test('syncNow gives a fresh copy its own ID when the original was deleted before sync', async () => {
	notices.length = 0;
	const b2 = makeMemoryB2([['bettersync/note.txt', 'base', 'stable-id']]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('copy-then-delete');
	configurePlugin(plugin);
	plugin.settings.opsSite = TEST_SITE;
	plugin.settings.syncedAt = Date.now();
	plugin.settings.knownRemotePaths = ['note.txt'];
	plugin.settings.fileIds = { 'note.txt': 'stable-id' };
	plugin.settings.syncedHashes = { 'stable-id': hashBytes(text('base')) };
	const copy = new TFile('copy.txt', text('base'));
	copy.stat.mtime = plugin.settings.syncedAt + 1_000;
	plugin.app.vault.files.push(copy);

	await plugin.commands[0].callback();

	assert.deepEqual(notices, ['BetterSync: Upload complete: 1 uploaded, 1 deleted, 0 unchanged, 0 failed']);
	const copyId = b2.files.get('bettersync/copy.txt')?.id;
	assert.ok(copyId);
	assert.notEqual(copyId, 'stable-id');
	assert.equal(b2.files.has('bettersync/note.txt'), false);
	assert.equal(plugin.settings.fileIds['copy.txt'], copyId);
	const ops = JSON.parse(readText(b2.files.get('bettersync/.bettersync-ops/test-site.json').data));
	assert.ok(ops.o.some((op) => op.k === 'delete' && op.id === 'stable-id'));
	assert.ok(ops.o.some((op) => op.k === 'put' && op.id === copyId));
	assert.ok(!plugin.logs.some((line) => line.startsWith('Renamed:')));

	setRequestHandler(null);
});

test('syncNow keeps the original ID on a rename when another copy is new', async () => {
	notices.length = 0;
	const b2 = makeMemoryB2([['bettersync/note.txt', 'base', 'stable-id']]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('copy-and-rename');
	configurePlugin(plugin);
	plugin.settings.opsSite = TEST_SITE;
	plugin.settings.syncedAt = Date.now();
	plugin.settings.knownRemotePaths = ['note.txt'];
	plugin.settings.fileIds = { 'note.txt': 'stable-id' };
	plugin.settings.syncedHashes = { 'stable-id': hashBytes(text('base')) };
	const copy = new TFile('copy.txt', text('base'));
	copy.stat.mtime = plugin.settings.syncedAt + 1_000;
	const renamed = new TFile('renamed.txt', text('base'));
	renamed.stat.mtime = plugin.settings.syncedAt - 1_000;
	plugin.app.vault.files.push(copy, renamed);

	await plugin.commands[0].callback();

	assert.deepEqual(notices, ['BetterSync: Upload complete: 2 uploaded, 1 deleted, 0 unchanged, 0 failed']);
	const copyId = b2.files.get('bettersync/copy.txt')?.id;
	assert.ok(copyId);
	assert.notEqual(copyId, 'stable-id');
	assert.equal(b2.files.get('bettersync/renamed.txt')?.id, 'stable-id');
	assert.equal(plugin.settings.fileIds['copy.txt'], copyId);
	assert.equal(plugin.settings.fileIds['renamed.txt'], 'stable-id');
	const ops = JSON.parse(readText(b2.files.get('bettersync/.bettersync-ops/test-site.json').data));
	assert.ok(ops.o.some((op) => op.k === 'move' && op.id === 'stable-id' && op.p === 'renamed.txt'));
	assert.ok(ops.o.some((op) => op.k === 'put' && op.id === copyId));
	assert.ok(!ops.o.some((op) => op.k === 'delete' && op.id === 'stable-id'));
	assert.ok(plugin.logs.includes('Renamed: note.txt -> renamed.txt'));

	setRequestHandler(null);
});

test('downloadNow creates a copied file from B2 with its own stable ID', async () => {
	notices.length = 0;
	const b2 = makeMemoryB2([
		['bettersync/note.txt', 'base', 'stable-note'],
		['bettersync/copy.txt', 'base', 'stable-copy'],
	]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('copy-download');
	configurePlugin(plugin);
	plugin.settings.knownRemotePaths = ['note.txt'];
	plugin.settings.fileIds = { 'note.txt': 'stable-note' };
	plugin.settings.syncedHashes = { 'stable-note': hashBytes(text('base')) };
	plugin.app.vault.files.push(new TFile('note.txt', text('base')));

	await plugin.commands[1].callback();

	assert.deepEqual(notices, ['BetterSync: Download complete: 1 downloaded, 0 deleted, 1 unchanged, 0 failed']);
	const copy = plugin.app.vault.files.find((file) => file.path === 'copy.txt');
	assert.ok(copy);
	assert.equal(readText(copy.data), 'base');
	assert.equal(plugin.settings.fileIds['copy.txt'], 'stable-copy');
	assert.equal(plugin.settings.fileIds['note.txt'], 'stable-note');
	assert.ok(!plugin.logs.some((line) => line.startsWith('Renamed:')));

	setRequestHandler(null);
});

test('syncNow creates a local conflict copy when both sides changed', async () => {
	notices.length = 0;
	const baseHash = hashOf('base');
	const localHash = hashOf('local');
	const remoteHash = hashOf('remote');
	const localData = new TextEncoder().encode('local').buffer;
	const remoteData = new TextEncoder().encode('remote').buffer;

	setRequestHandler(async (options) => {
		if (options.url === 'https://api.backblazeb2.com/b2api/v3/b2_authorize_account') {
			return {
				status: 200,
				json: {
					accountId: 'account-id',
					authorizationToken: 'auth-token',
					apiInfo: {
						storageApi: {
							apiUrl: 'https://api.example',
							downloadUrl: 'https://download.example',
							bucketId: 'bucket-id',
							bucketName: 'test-bucket',
						},
					},
				},
			};
		}
		if (options.url === 'https://api.example/b2api/v3/b2_list_file_names') {
			return {
				status: 200,
				json: { files: [{ fileName: 'bettersync/note.txt', fileId: 'remote-file-id', contentSha1: remoteHash, size: 6, fileInfo: { 'bettersync-id': 'stable-id' } }] },
			};
		}
		if (options.url === 'https://api.example/b2api/v3/b2_get_upload_url') {
			return { status: 200, json: { uploadUrl: 'https://upload.example', authorizationToken: 'upload-token' } };
		}
		if (options.url.startsWith('https://download.example/file/test-bucket/bettersync/note.txt')) {
			return { status: 200, json: {}, arrayBuffer: remoteData };
		}
		if (options.url === 'https://upload.example') {
			return { status: 200, json: { fileId: 'new-file-id' } };
		}
		throw new Error(`Unexpected request: ${options.url}`);
	});

	const plugin = await makePlugin();
	plugin.settings.bucket = 'test-bucket';
	plugin.settings.keyId = 'key-id';
	plugin.settings.applicationKey = 'application-key';
	plugin.settings.prefix = 'bettersync';
	plugin.settings.knownRemotePaths = ['note.txt'];
	plugin.settings.knownRemoteScope = 'test-bucket/bettersync';
	plugin.settings.fileIds = { 'note.txt': 'stable-id' };
	plugin.settings.syncedHashes = { 'stable-id': baseHash };
	plugin.app.vault.files.push(new TFile('note.txt', localData));

	await plugin.commands.find((entry) => entry.id === 'sync-now').callback();

	const uploadRequest = requests.find((request) => request.url === 'https://upload.example');
	assert.equal(Buffer.from(uploadRequest.body).toString(), 'local');
	assert.equal(uploadRequest.headers['X-Bz-Info-betterSync-Id'], 'stable-id');
	const conflict = plugin.app.vault.files.find((file) => file.path.includes('conflict from B2'));
	assert.ok(conflict);
	assert.equal(Buffer.from(conflict.data).toString(), 'remote');
	assert.ok(plugin.logs.some((line) => line.startsWith('Conflict copy: ')));
	assert.deepEqual(notices, ['BetterSync: Upload complete: 1 uploaded, 0 deleted, 0 unchanged, 0 failed']);
	assert.deepEqual(plugin.settings.syncedHashes, { 'stable-id': localHash });
	assert.deepEqual(plugin.settings.knownRemotePaths, ['note.txt']);
	assert.deepEqual(Object.keys(plugin.settings.fileIds), ['note.txt']);

	setRequestHandler(null);
});

test('syncNow deletes known remote files that were removed locally', async () => {
	notices.length = 0;
	const helloHash = 'aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d';
	const hello = new TextEncoder().encode('hello').buffer;

	setRequestHandler(async (options) => {
		if (options.url === 'https://api.backblazeb2.com/b2api/v3/b2_authorize_account') {
			return {
				status: 200,
				json: {
					accountId: 'account-id',
					authorizationToken: 'auth-token',
					apiInfo: {
						storageApi: {
							apiUrl: 'https://api.example',
							downloadUrl: 'https://download.example',
							bucketId: 'bucket-id',
							bucketName: 'test-bucket',
						},
					},
				},
			};
		}
		if (options.url === 'https://api.example/b2api/v3/b2_list_file_names') {
			return {
				status: 200,
				json: {
					files: [
						{ fileName: 'bettersync/same.txt', fileId: 'same-file-id', contentSha1: helloHash, size: 5 },
						{ fileName: 'bettersync/gone.txt', fileId: 'gone-file-id', contentSha1: helloHash, size: 5 },
						{ fileName: 'bettersync/unindexed.txt', fileId: 'unindexed-file-id', contentSha1: helloHash, size: 5 },
					],
				},
			};
		}
		if (options.url === 'https://api.example/b2api/v3/b2_get_upload_url') {
			return {
				status: 200,
				json: { uploadUrl: 'https://upload.example', authorizationToken: 'upload-token' },
			};
		}
		if (options.url === 'https://api.example/b2api/v3/b2_delete_file_version') {
			return { status: 200, json: { fileId: 'gone-file-id' } };
		}
		throw new Error(`Unexpected request: ${options.url}`);
	});

	const plugin = await makePlugin();
	plugin.settings.bucket = 'test-bucket';
	plugin.settings.keyId = 'key-id';
	plugin.settings.applicationKey = 'application-key';
	plugin.settings.prefix = 'bettersync';
	plugin.settings.knownRemotePaths = ['gone.txt'];
	plugin.settings.knownRemoteScope = 'test-bucket/bettersync';
	plugin.app.vault.files.push(new TFile('same.txt', hello));

	const command = plugin.commands.find((entry) => entry.id === 'sync-now');
	await command.callback();

	const deleteRequests = requests.filter((request) => request.url.endsWith('b2_delete_file_version'));
	assert.equal(deleteRequests.length, 1);
	assert.deepEqual(JSON.parse(deleteRequests[0].body), { fileName: 'bettersync/gone.txt', fileId: 'gone-file-id' });
	assert.deepEqual(notices, ['BetterSync: Upload complete: 0 uploaded, 1 deleted, 1 unchanged, 0 failed']);
	assert.deepEqual(plugin.logs, [
		'Reading remote file list',
		'Remote file list: 3 files',
		'Preparing upload',
		'Uploading files',
		'Deleting removed files from B2',
		'Deleted from B2: gone.txt',
		'Upload complete: 0 uploaded, 1 deleted, 1 unchanged, 0 failed',
	]);
	assert.deepEqual(plugin.settings.knownRemotePaths, ['same.txt']);
	assert.equal(plugin.syncing, false);
	assert.equal(plugin.ribbonIcons[0].el.getAttribute('data-sync-state'), 'idle');

	setRequestHandler(null);
});

test('syncNow clears the index when the bucket or prefix changes', async () => {
	notices.length = 0;
	const helloHash = 'aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d';
	const hello = new TextEncoder().encode('hello').buffer;

	setRequestHandler(async (options) => {
		if (options.url === 'https://api.backblazeb2.com/b2api/v3/b2_authorize_account') {
			return {
				status: 200,
				json: {
					accountId: 'account-id',
					authorizationToken: 'auth-token',
					apiInfo: {
						storageApi: {
							apiUrl: 'https://api.example',
							downloadUrl: 'https://download.example',
							bucketId: 'bucket-id',
							bucketName: 'test-bucket',
						},
					},
				},
			};
		}
		if (options.url === 'https://api.example/b2api/v3/b2_list_file_names') {
			return {
				status: 200,
				json: { files: [{ fileName: 'bettersync/same.txt', fileId: 'same-file-id', contentSha1: helloHash, size: 5 }] },
			};
		}
		if (options.url === 'https://api.example/b2api/v3/b2_get_upload_url') {
			return {
				status: 200,
				json: { uploadUrl: 'https://upload.example', authorizationToken: 'upload-token' },
			};
		}
		throw new Error(`Unexpected request: ${options.url}`);
	});

	const plugin = await makePlugin();
	plugin.settings.bucket = 'test-bucket';
	plugin.settings.keyId = 'key-id';
	plugin.settings.applicationKey = 'application-key';
	plugin.settings.prefix = 'bettersync';
	plugin.settings.knownRemotePaths = ['old.txt'];
	plugin.settings.knownRemoteScope = 'other-bucket/old-prefix';
	plugin.settings.fileIds = { 'old.txt': 'stale-id' };
	plugin.settings.syncedHashes = { 'stale-id': helloHash };
	plugin.app.vault.files.push(new TFile('same.txt', hello));

	const command = plugin.commands.find((entry) => entry.id === 'sync-now');
	await command.callback();

	assert.equal(requests.some((request) => request.url.endsWith('b2_delete_file_version')), false);
	assert.deepEqual(plugin.settings.knownRemotePaths, ['same.txt']);
	assert.equal(plugin.settings.knownRemoteScope, 'test-bucket/bettersync');
	assert.equal(plugin.settings.fileIds['old.txt'], undefined);
	assert.ok(plugin.settings.fileIds['same.txt']);
	assert.equal(plugin.settings.syncedHashes['stale-id'], undefined);

	setRequestHandler(null);
});

test('downloadNow restores missing and changed files and skips unchanged ones', async () => {
	notices.length = 0;
	const helloHash = 'aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d';
	const worldHash = '7c211433f02071597741e6ff5a8ea34789abbf43';
	const worldData = new TextEncoder().encode('world').buffer;
	setRequestHandler(async (options) => {
		if (options.url === 'https://api.backblazeb2.com/b2api/v3/b2_authorize_account') {
			return {
				status: 200,
				json: {
					accountId: 'account-id',
					authorizationToken: 'auth-token',
					apiInfo: {
						storageApi: {
							apiUrl: 'https://api.example',
							downloadUrl: 'https://download.example',
							bucketId: 'bucket-id',
							bucketName: 'test-bucket',
						},
					},
				},
			};
		}
		if (options.url === 'https://api.example/b2api/v3/b2_list_file_names') {
			return {
				status: 200,
				json: {
					files: [
						{ fileName: 'bettersync/same.txt', fileId: 'same-file-id', contentSha1: helloHash, size: 5 },
						{ fileName: 'bettersync/changed.txt', fileId: 'changed-file-id', contentSha1: worldHash, size: 5 },
						{ fileName: 'bettersync/folder/new.txt', fileId: 'new-file-id', contentSha1: worldHash, size: 5 },
					],
				},
			};
		}
		if (options.url.startsWith('https://download.example/file/test-bucket/bettersync/')) {
			return { status: 200, json: {}, arrayBuffer: worldData };
		}
		throw new Error(`Unexpected request: ${options.url}`);
	});

	const plugin = await makePlugin();
	plugin.settings.bucket = 'test-bucket';
	plugin.settings.keyId = 'key-id';
	plugin.settings.applicationKey = 'application-key';
	plugin.settings.prefix = 'bettersync';
	plugin.app.vault.files.push(
		new TFile('same.txt', new TextEncoder().encode('hello').buffer),
		new TFile('changed.txt', new TextEncoder().encode('hello').buffer),
	);

	const command = plugin.commands.find((entry) => entry.id === 'download-now');
	await command.callback();

	assert.equal(requests.length, 6);
	assert.deepEqual(notices, ['BetterSync: Download complete: 2 downloaded, 0 deleted, 1 unchanged, 0 failed']);
	assert.deepEqual(plugin.logs, [
		'Reading remote file list',
		'Remote file list: 3 files',
		'Downloading files',
		'Downloaded: changed.txt',
		'Downloaded: folder/new.txt',
		'Deleting removed files',
		'Download complete: 2 downloaded, 0 deleted, 1 unchanged, 0 failed',
	]);
	assert.deepEqual(plugin.settings.knownRemotePaths, ['same.txt', 'changed.txt', 'folder/new.txt']);
	assert.equal(plugin.settings.knownRemoteScope, 'test-bucket/bettersync');
	assert.equal(Buffer.from(plugin.app.vault.files.find((file) => file.path === 'changed.txt').data).toString(), 'world');
	assert.equal(Buffer.from(plugin.app.vault.files.find((file) => file.path === 'folder/new.txt').data).toString(), 'world');
	assert.deepEqual([...plugin.app.vault.folders], ['folder']);
	assert.equal(plugin.syncing, false);
	assert.equal(plugin.ribbonIcons[0].el.getAttribute('data-sync-state'), 'idle');

	setRequestHandler(null);
});

test('downloadNow renames a local file when B2 reports its stable ID at a new path', async () => {
	notices.length = 0;
	const helloHash = 'aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d';
	const hello = new TextEncoder().encode('hello').buffer;

	setRequestHandler(async (options) => {
		if (options.url === 'https://api.backblazeb2.com/b2api/v3/b2_authorize_account') {
			return {
				status: 200,
				json: {
					accountId: 'account-id',
					authorizationToken: 'auth-token',
					apiInfo: {
						storageApi: {
							apiUrl: 'https://api.example',
							downloadUrl: 'https://download.example',
							bucketId: 'bucket-id',
							bucketName: 'test-bucket',
						},
					},
				},
			};
		}
		if (options.url === 'https://api.example/b2api/v3/b2_list_file_names') {
			return {
				status: 200,
				json: {
					files: [{
						fileName: 'bettersync/new.txt',
						fileId: 'new-file-id',
						contentSha1: helloHash,
						size: 5,
						fileInfo: { 'bettersync-id': 'stable-id' },
					}],
				},
			};
		}
		throw new Error(`Unexpected request: ${options.url}`);
	});

	const plugin = await makePlugin();
	plugin.settings.bucket = 'test-bucket';
	plugin.settings.keyId = 'key-id';
	plugin.settings.applicationKey = 'application-key';
	plugin.settings.prefix = 'bettersync';
	plugin.settings.knownRemotePaths = ['old.txt'];
	plugin.settings.knownRemoteScope = 'test-bucket/bettersync';
	plugin.settings.fileIds = { 'old.txt': 'stable-id' };
	plugin.app.vault.files.push(new TFile('old.txt', hello));

	await plugin.commands.find((entry) => entry.id === 'download-now').callback();

	assert.deepEqual([...plugin.app.vault.files].map((file) => file.path), ['new.txt']);
	assert.equal(Buffer.from(plugin.app.vault.files[0].data).toString(), 'hello');
	assert.equal(requests.some((request) => request.url.startsWith('https://download.example')), false);
	assert.ok(plugin.logs.includes('Renamed: old.txt -> new.txt'));
	assert.deepEqual(notices, ['BetterSync: Download complete: 0 downloaded, 0 deleted, 1 unchanged, 0 failed']);
	assert.deepEqual(plugin.settings.knownRemotePaths, ['new.txt']);
	assert.deepEqual(plugin.settings.fileIds, { 'new.txt': 'stable-id' });

	setRequestHandler(null);
});

test('downloadNow creates a local conflict copy when both sides changed', async () => {
	notices.length = 0;
	const baseHash = hashOf('base');
	const localHash = hashOf('local');
	const remoteHash = hashOf('remote');
	const localData = new TextEncoder().encode('local').buffer;
	const remoteData = new TextEncoder().encode('remote').buffer;

	setRequestHandler(async (options) => {
		if (options.url === 'https://api.backblazeb2.com/b2api/v3/b2_authorize_account') {
			return {
				status: 200,
				json: {
					accountId: 'account-id',
					authorizationToken: 'auth-token',
					apiInfo: {
						storageApi: {
							apiUrl: 'https://api.example',
							downloadUrl: 'https://download.example',
							bucketId: 'bucket-id',
							bucketName: 'test-bucket',
						},
					},
				},
			};
		}
		if (options.url === 'https://api.example/b2api/v3/b2_list_file_names') {
			return {
				status: 200,
				json: { files: [{ fileName: 'bettersync/note.txt', fileId: 'remote-file-id', contentSha1: remoteHash, size: 6, fileInfo: { 'bettersync-id': 'stable-id' } }] },
			};
		}
		if (options.url.startsWith('https://download.example/file/test-bucket/bettersync/note.txt')) {
			return { status: 200, json: {}, arrayBuffer: remoteData };
		}
		throw new Error(`Unexpected request: ${options.url}`);
	});

	const plugin = await makePlugin();
	plugin.settings.bucket = 'test-bucket';
	plugin.settings.keyId = 'key-id';
	plugin.settings.applicationKey = 'application-key';
	plugin.settings.prefix = 'bettersync';
	plugin.settings.knownRemotePaths = ['note.txt'];
	plugin.settings.knownRemoteScope = 'test-bucket/bettersync';
	plugin.settings.fileIds = { 'note.txt': 'stable-id' };
	plugin.settings.syncedHashes = { 'stable-id': baseHash };
	plugin.app.vault.files.push(new TFile('note.txt', localData));

	await plugin.commands.find((entry) => entry.id === 'download-now').callback();

	assert.equal(Buffer.from(plugin.app.vault.files.find((file) => file.path === 'note.txt').data).toString(), 'remote');
	const conflict = plugin.app.vault.files.find((file) => file.path.includes('conflict from local'));
	assert.ok(conflict);
	assert.equal(Buffer.from(conflict.data).toString(), 'local');
	assert.ok(plugin.logs.some((line) => line.startsWith('Conflict copy: ')));
	assert.deepEqual(notices, ['BetterSync: Download complete: 1 downloaded, 0 deleted, 0 unchanged, 0 failed']);
	assert.deepEqual(plugin.settings.syncedHashes, { 'stable-id': remoteHash });
	assert.deepEqual(plugin.settings.knownRemotePaths, ['note.txt']);

	setRequestHandler(null);
});

test('downloadNow deletes only previously known files that disappeared from B2', async () => {
	notices.length = 0;
	const helloHash = 'aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d';
	const hello = new TextEncoder().encode('hello').buffer;
	let remoteNames = ['same.txt', 'gone.txt'];

	setRequestHandler(async (options) => {
		if (options.url === 'https://api.backblazeb2.com/b2api/v3/b2_authorize_account') {
			return {
				status: 200,
				json: {
					accountId: 'account-id',
					authorizationToken: 'auth-token',
					apiInfo: {
						storageApi: {
							apiUrl: 'https://api.example',
							downloadUrl: 'https://download.example',
							bucketId: 'bucket-id',
							bucketName: 'test-bucket',
						},
					},
				},
			};
		}
		if (options.url === 'https://api.example/b2api/v3/b2_list_file_names') {
			return {
				status: 200,
				json: {
					files: remoteNames.map((name) => ({
						fileName: `bettersync/${name}`,
						fileId: `file-id-${name}`,
						contentSha1: helloHash,
						size: 5,
					})),
				},
			};
		}
		throw new Error(`Unexpected request: ${options.url}`);
	});

	const plugin = await makePlugin();
	plugin.settings.bucket = 'test-bucket';
	plugin.settings.keyId = 'key-id';
	plugin.settings.applicationKey = 'application-key';
	plugin.settings.prefix = 'bettersync';
	plugin.settings.knownRemotePaths = [];
	plugin.settings.knownRemoteScope = '';
	plugin.app.vault.files.push(
		new TFile('same.txt', hello),
		new TFile('gone.txt', hello),
		new TFile('unrelated.txt', hello),
	);

	const command = plugin.commands.find((entry) => entry.id === 'download-now');
	await command.callback();

	assert.deepEqual([...plugin.app.vault.files].map((file) => file.path), ['same.txt', 'gone.txt', 'unrelated.txt']);
	assert.deepEqual(plugin.settings.knownRemotePaths, ['same.txt', 'gone.txt']);
	assert.equal(plugin.settings.knownRemoteScope, 'test-bucket/bettersync');

	remoteNames = ['same.txt'];
	notices.length = 0;
	await command.callback();

	assert.deepEqual(notices, ['BetterSync: Download complete: 0 downloaded, 1 deleted, 1 unchanged, 0 failed']);
	assert.ok(plugin.logs.includes('Deleted: gone.txt'));
	assert.deepEqual([...plugin.app.vault.files].map((file) => file.path), ['same.txt', 'unrelated.txt']);
	assert.deepEqual(plugin.settings.knownRemotePaths, ['same.txt']);
	assert.equal(plugin.syncing, false);
	assert.equal(plugin.ribbonIcons[0].el.getAttribute('data-sync-state'), 'idle');

	setRequestHandler(null);
});

test('downloadNow clears the index when the bucket or prefix changes', async () => {
	notices.length = 0;
	const helloHash = 'aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d';
	const hello = new TextEncoder().encode('hello').buffer;

	setRequestHandler(async (options) => {
		if (options.url === 'https://api.backblazeb2.com/b2api/v3/b2_authorize_account') {
			return {
				status: 200,
				json: {
					accountId: 'account-id',
					authorizationToken: 'auth-token',
					apiInfo: {
						storageApi: {
							apiUrl: 'https://api.example',
							downloadUrl: 'https://download.example',
							bucketId: 'bucket-id',
							bucketName: 'test-bucket',
						},
					},
				},
			};
		}
		if (options.url === 'https://api.example/b2api/v3/b2_list_file_names') {
			return {
				status: 200,
				json: { files: [{ fileName: 'bettersync/same.txt', fileId: 'same-file-id', contentSha1: helloHash, size: 5 }] },
			};
		}
		throw new Error(`Unexpected request: ${options.url}`);
	});

	const plugin = await makePlugin();
	plugin.settings.bucket = 'test-bucket';
	plugin.settings.keyId = 'key-id';
	plugin.settings.applicationKey = 'application-key';
	plugin.settings.prefix = 'bettersync';
	plugin.settings.knownRemotePaths = ['old.txt'];
	plugin.settings.knownRemoteScope = 'other-bucket/old-prefix';
	plugin.settings.fileIds = { 'old.txt': 'stale-id' };
	plugin.settings.syncedHashes = { 'stale-id': helloHash };
	plugin.app.vault.files.push(new TFile('old.txt', hello), new TFile('same.txt', hello));

	const command = plugin.commands.find((entry) => entry.id === 'download-now');
	await command.callback();

	assert.deepEqual([...plugin.app.vault.files].map((file) => file.path), ['old.txt', 'same.txt']);
	assert.deepEqual(plugin.settings.knownRemotePaths, ['same.txt']);
	assert.equal(plugin.settings.knownRemoteScope, 'test-bucket/bettersync');
	assert.equal(plugin.settings.fileIds['old.txt'], undefined);
	assert.ok(plugin.settings.fileIds['same.txt']);
	assert.equal(plugin.settings.syncedHashes['stale-id'], undefined);

	setRequestHandler(null);
});

test('settings persist across plugin instances', async () => {
	const plugin = await makePlugin();
	plugin.settings.bucket = 'test-bucket';
	plugin.settings.keyId = 'test-key';
	plugin.settings.applicationKey = 'secret';
	plugin.settings.prefix = 'vault-1';
	plugin.settings.knownRemotePaths = ['known.txt'];
	plugin.settings.knownRemoteScope = 'test-bucket/vault-1';
	plugin.settings.fileIds = { 'known.txt': 'stable-id' };
	plugin.settings.syncedHashes = { 'stable-id': 'abc123' };
	await plugin.saveSettings();

	const restored = new BetterSyncPlugin(makeApp(), makeManifest());
	await restored.onload();

	assert.equal(restored.settings.bucket, 'test-bucket');
	assert.equal(restored.settings.keyId, 'test-key');
	assert.equal(restored.settings.applicationKey, 'secret');
	assert.equal(restored.settings.prefix, 'vault-1');
	assert.deepEqual(restored.settings.knownRemotePaths, ['known.txt']);
	assert.equal(restored.settings.knownRemoteScope, 'test-bucket/vault-1');
	assert.deepEqual(restored.settings.fileIds, { 'known.txt': 'stable-id' });
	assert.deepEqual(restored.settings.syncedHashes, { 'stable-id': 'abc123' });
});

test('settings tab exposes the B2 fields and config sync toggle', async () => {
	const plugin = await makePlugin();
	const tab = plugin.settingTabs[0];
	tab.display();

	assert.deepEqual(tab.containerEl.settings.map((setting) => setting.name), [
		'Bucket',
		'Key ID',
		'Application key',
		'Remote prefix',
		'Sync Obsidian settings',
	]);
	assert.equal(tab.containerEl.settings[2].texts[0].inputEl.type, 'password');
	assert.equal(tab.containerEl.settings[4].toggle.value, true);
});

test('B2 connection command authorizes, finds the bucket and returns to idle', async () => {
	notices.length = 0;
	setRequestHandler(async (options) => {
		if (options.url === 'https://api.backblazeb2.com/b2api/v3/b2_authorize_account') {
			return {
				status: 200,
				json: {
					accountId: 'account-id',
					authorizationToken: 'auth-token',
					apiInfo: {
						storageApi: {
							apiUrl: 'https://api.example',
							downloadUrl: 'https://download.example',
						},
					},
				},
			};
		}
		if (options.url === 'https://api.example/b2api/v3/b2_list_buckets') {
			return {
				status: 200,
				json: { buckets: [{ bucketId: 'bucket-id', bucketName: 'test-bucket' }] },
			};
		}
		throw new Error(`Unexpected request: ${options.url}`);
	});

	const plugin = await makePlugin();
	plugin.settings.bucket = 'test-bucket';
	plugin.settings.keyId = 'key-id';
	plugin.settings.applicationKey = 'application-key';

	const command = plugin.commands.find((entry) => entry.id === 'test-b2-connection');
	await command.callback();

	assert.equal(requests.length, 2);
	assert.equal(requests[0].url, 'https://api.backblazeb2.com/b2api/v3/b2_authorize_account');
	assert.match(requests[0].headers.Authorization, /^Basic /);
	assert.equal(requests[1].headers.Authorization, 'auth-token');
	assert.deepEqual(JSON.parse(requests[1].body), {
		accountId: 'account-id',
		bucketName: 'test-bucket',
	});
	assert.deepEqual(notices, ['BetterSync: B2 connection OK: bucket test-bucket']);
	assert.equal(plugin.syncing, false);
	assert.equal(plugin.ribbonIcons[0].el.getAttribute('data-sync-state'), 'idle');
	assert.deepEqual(plugin.logs, ['B2 connection OK: bucket test-bucket']);

	setRequestHandler(null);
});

test('syncNow bootstraps a CRDT sidecar for a text note and repeats as a no-op', async () => {
	notices.length = 0;
	const b2 = makeMemoryB2([['bettersync/note.md', 'base', 'stable-id']]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('crdt-bootstrap');
	configurePlugin(plugin);
	plugin.settings.knownRemotePaths = ['note.md'];
	plugin.settings.fileIds = { 'note.md': 'stable-id' };
	plugin.settings.syncedHashes = { 'stable-id': hashOf('base') };
	plugin.app.vault.files.push({ path: 'note.md', data: text('base') });

	await plugin.commands[0].callback();

	assert.deepEqual(notices, ['BetterSync: Upload complete: 1 uploaded, 0 deleted, 0 unchanged, 0 failed']);
	assert.equal(b2.files.size, 4);
	assert.ok(b2.files.has('bettersync/.bettersync-crdt/stable-id.json'));
	assert.ok([...b2.files.keys()].some((name) => name.startsWith('bettersync/.bettersync-ops/')));
	assert.equal(readText(b2.files.get('bettersync/note.md').data), 'base');
	assert.ok(plugin.settings.crdtDocs['stable-id']);
	assert.equal(plugin.settings.crdtDocHashes['stable-id'], hashOf(plugin.settings.crdtDocs['stable-id']));

	notices.length = 0;
	await plugin.commands[0].callback();
	assert.deepEqual(notices, ['BetterSync: Upload complete: 0 uploaded, 0 deleted, 1 unchanged, 0 failed']);
	assert.equal(b2.files.size, 4);

	setRequestHandler(null);
});

test('syncNow merges simultaneous edits to a shared text note', async () => {
	notices.length = 0;
	const b2 = makeMemoryB2([['bettersync/note.md', 'base', 'stable-id']]);
	setRequestHandler(b2.handler);
	const one = await makePlugin('crdt-one');
	const two = await makePlugin('crdt-two');
	for (const plugin of [one, two]) {
		configurePlugin(plugin);
		plugin.settings.knownRemotePaths = ['note.md'];
		plugin.settings.fileIds = { 'note.md': 'stable-id' };
		plugin.settings.syncedHashes = { 'stable-id': hashOf('base') };
		plugin.app.vault.files.push({ path: 'note.md', data: text('base') });
	}

	// One bootstraps the shared CRDT state on B2.
	await one.commands[0].callback();
	// Two downloads the sidecar even though its note is unchanged.
	await two.commands[1].callback();
	assert.ok(two.settings.crdtDocs['stable-id']);

	// Both edit at the same time without seeing the other's change.
	one.app.vault.files[0].data = text('line from A\nbase');
	two.app.vault.files[0].data = text('base\nline from B');

	await one.commands[0].callback();
	await two.commands[0].callback();

	const merged = 'line from A\nbase\nline from B';
	assert.equal(readText(two.app.vault.files[0].data), merged);
	assert.equal(readText(b2.files.get('bettersync/note.md').data), merged);
	assert.equal(two.settings.syncedHashes['stable-id'], hashOf(merged));
	assert.ok(two.logs.includes('Merged: note.md'));
	assert.ok(two.logs.every((entry) => !entry.startsWith('Conflict copy:')));

	setRequestHandler(null);
});

test('syncNow falls back to a conflict copy for text notes with no CRDT sidecar', async () => {
	notices.length = 0;
	const b2 = makeMemoryB2([['bettersync/note.md', 'remote', 'stable-id']]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('crdt-fallback');
	configurePlugin(plugin);
	plugin.settings.knownRemotePaths = ['note.md'];
	plugin.settings.fileIds = { 'note.md': 'stable-id' };
	plugin.settings.syncedHashes = { 'stable-id': hashOf('base') };
	plugin.app.vault.files.push({ path: 'note.md', data: text('local') });

	await plugin.commands[0].callback();

	const conflict = plugin.app.vault.files.find((file) => file.path.includes('(conflict from B2'));
	assert.ok(conflict);
	assert.equal(readText(conflict.data), 'remote');
	assert.equal(readText(plugin.app.vault.files.find((file) => file.path === 'note.md').data), 'local');
	assert.ok(plugin.logs.some((entry) => entry.startsWith('Conflict copy:')));
	assert.equal(b2.files.size, 3);

	setRequestHandler(null);
});

test('downloadNow restores a missing text note from its CRDT sidecar', async () => {
	notices.length = 0;
	const bootstrapB2 = makeMemoryB2([['bettersync/note.md', 'shared text', 'stable-id']]);
	setRequestHandler(bootstrapB2.handler);
	const source = await makePlugin('crdt-source');
	configurePlugin(source);
	source.settings.knownRemotePaths = ['note.md'];
	source.settings.fileIds = { 'note.md': 'stable-id' };
	source.settings.syncedHashes = { 'stable-id': hashOf('shared text') };
	source.app.vault.files.push({ path: 'note.md', data: text('shared text') });
	await source.commands[0].callback();
	const sidecar = source.settings.crdtDocs['stable-id'];

	const b2 = makeMemoryB2([
		['bettersync/note.md', 'shared text', 'stable-id'],
		['bettersync/.bettersync-crdt/stable-id.json', sidecar],
	]);
	setRequestHandler(b2.handler);
	notices.length = 0;
	const plugin = await makePlugin('crdt-restore');
	configurePlugin(plugin);
	await plugin.commands[1].callback();

	const restored = plugin.app.vault.files.find((file) => file.path === 'note.md');
	assert.ok(restored);
	assert.equal(readText(restored.data), 'shared text');
	assert.ok(plugin.settings.crdtDocs['stable-id']);
	assert.equal(JSON.parse(plugin.settings.crdtDocs['stable-id']).a.length, JSON.parse(sidecar).a.length);
	assert.deepEqual(notices, ['BetterSync: Download complete: 1 downloaded, 0 deleted, 0 unchanged, 0 failed']);

	setRequestHandler(null);
});

test('syncNow records puts, moves and deletes in the vault operation log', async () => {
	notices.length = 0;
	const b2 = makeMemoryB2([['bettersync/note.txt', 'base', 'stable-id']]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('ops-record');
	configurePlugin(plugin);
	plugin.settings.knownRemotePaths = ['note.txt'];
	plugin.settings.fileIds = { 'note.txt': 'stable-id' };
	plugin.settings.syncedHashes = { 'stable-id': hashOf('base') };
	const tracked = new TFile('note.txt', text('base'));
	tracked.stat.mtime = 0;
	plugin.app.vault.files.push(tracked);

	await plugin.commands[0].callback();
	assert.equal([...b2.files.keys()].some((name) => name.startsWith('bettersync/.bettersync-ops/')), false);

	await plugin.app.vault.rename(plugin.app.vault.files[0], 'moved.txt');
	await plugin.commands[0].callback();

	await plugin.app.vault.delete(plugin.app.vault.files[0]);
	await plugin.commands[0].callback();

	plugin.app.vault.files.push(new TFile('new.txt', text('fresh')));
	await plugin.commands[0].callback();

	const logName = [...b2.files.keys()].find((name) => name.startsWith('bettersync/.bettersync-ops/'));
	assert.ok(logName);
	const log = JSON.parse(readText(b2.files.get(logName).data));
	assert.equal(log.s, plugin.settings.opsSite);
	assert.equal(log.q, 4);
	assert.deepEqual(log.o.map((op) => op.k), ['move', 'put', 'delete', 'put']);
	assert.deepEqual(log.o[0], { ...log.o[0], f: 'note.txt', p: 'moved.txt' });
	assert.equal(log.o[3].h, hashOf('fresh'));

	setRequestHandler(null);
});

test('downloadNow preserves an unsynced edit as a conflict copy when another vault deleted the file', async () => {
	notices.length = 0;
	const b2 = makeMemoryB2([['bettersync/note.txt', 'base', 'stable-id']]);
	setRequestHandler(b2.handler);
	const one = await makePlugin('ops-delete-one');
	const two = await makePlugin('ops-delete-two');
	for (const plugin of [one, two]) {
		configurePlugin(plugin);
		plugin.settings.knownRemotePaths = ['note.txt'];
		plugin.settings.fileIds = { 'note.txt': 'stable-id' };
		plugin.settings.syncedHashes = { 'stable-id': hashOf('base') };
		plugin.app.vault.files.push(new TFile('note.txt', text('base')));
	}

	await one.app.vault.delete(one.app.vault.files[0]);
	await one.commands[0].callback();
	assert.equal(b2.files.has('bettersync/note.txt'), false);

	two.app.vault.files[0].data = text('edited offline');
	notices.length = 0;
	await two.commands[1].callback();

	const conflict = two.app.vault.files.find((file) => file.path.includes('(conflict from B2'));
	assert.ok(conflict);
	assert.equal(readText(conflict.data), 'edited offline');
	assert.equal(two.app.vault.files.some((file) => file.path === 'note.txt'), false);
	assert.ok(two.logs.some((line) => line.startsWith('Deleted: note.txt (remote delete) (conflict copy:')));
	assert.deepEqual(notices, ['BetterSync: Download complete: 0 downloaded, 1 deleted, 0 unchanged, 0 failed']);

	setRequestHandler(null);
});

test('syncNow preserves an unsynced edit when another vault has already deleted the file', async () => {
	notices.length = 0;
	const b2 = makeMemoryB2([['bettersync/note.txt', 'base', 'stable-id']]);
	setRequestHandler(b2.handler);
	const one = await makePlugin('ops-upload-one');
	const two = await makePlugin('ops-upload-two');
	for (const plugin of [one, two]) {
		configurePlugin(plugin);
		plugin.settings.knownRemotePaths = ['note.txt'];
		plugin.settings.fileIds = { 'note.txt': 'stable-id' };
		plugin.settings.syncedHashes = { 'stable-id': hashOf('base') };
		plugin.app.vault.files.push(new TFile('note.txt', text('base')));
	}

	await one.app.vault.delete(one.app.vault.files[0]);
	await one.commands[0].callback();

	two.app.vault.files[0].data = text('edited offline');
	notices.length = 0;
	await two.commands[0].callback();

	const conflict = two.app.vault.files.find((file) => file.path.includes('(conflict from B2'));
	assert.ok(conflict);
	assert.equal(readText(conflict.data), 'edited offline');
	assert.equal(two.app.vault.files.some((file) => file.path === 'note.txt'), false);
	assert.deepEqual(b2.files.has('bettersync/note.txt'), false);
	assert.deepEqual(notices, ['BetterSync: Upload complete: 0 uploaded, 1 deleted, 0 unchanged, 0 failed']);

	setRequestHandler(null);
});

test('downloadNow ignores a delete operation while the file still exists on B2', async () => {
	notices.length = 0;
	const log = JSON.stringify({
		s: 'other-vault',
		q: 1,
		o: [{ t: 1, s: 'other-vault', q: 1, k: 'delete', id: 'stable-id', p: 'note.txt' }],
	});
	const b2 = makeMemoryB2([
		['bettersync/note.txt', 'base', 'stable-id'],
		['bettersync/.bettersync-ops/other-vault.json', log],
	]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('ops-stale-delete');
	configurePlugin(plugin);
	plugin.app.vault.files.push(new TFile('note.txt', text('base')));

	await plugin.commands[1].callback();

	assert.equal(plugin.app.vault.files.some((file) => file.path === 'note.txt'), true);
	assert.equal(plugin.app.vault.files.some((file) => file.path.includes('conflict')), false);
	assert.deepEqual(notices, ['BetterSync: Download complete: 0 downloaded, 0 deleted, 1 unchanged, 0 failed']);

	setRequestHandler(null);
});

test('syncNow uploads .obsidian settings and plugin data but excludes local credentials', async () => {
	notices.length = 0;
	const b2 = makeMemoryB2();
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('config-upload');
	configurePlugin(plugin);
	plugin.app.vault.adapter.files.set('.obsidian/app.json', text('{"a":1}'));
	plugin.app.vault.adapter.files.set('.obsidian/plugins/other/data.json', text('{"token":"x"}'));
	plugin.app.vault.adapter.files.set('.obsidian/plugins/bettersync/data.json', text('{"secret":"local"}'));
	plugin.app.vault.adapter.files.set('.obsidian/workspace.json', text('{"layout":{}}'));

	await plugin.commands[0].callback();

	assert.deepEqual(notices, ['BetterSync: Upload complete: 2 uploaded, 0 deleted, 0 unchanged, 0 failed']);
	assert.equal(readText(b2.files.get('bettersync/.obsidian/app.json').data), '{"a":1}');
	assert.equal(readText(b2.files.get('bettersync/.obsidian/plugins/other/data.json').data), '{"token":"x"}');
	assert.equal(b2.files.has('bettersync/.obsidian/plugins/bettersync/data.json'), false);
	assert.equal(b2.files.has('bettersync/.obsidian/workspace.json'), false);
	assert.equal(plugin.settings.knownRemotePaths.includes('.obsidian/app.json'), true);

	notices.length = 0;
	await plugin.commands[0].callback();
	assert.deepEqual(notices, ['BetterSync: Upload complete: 0 uploaded, 0 deleted, 2 unchanged, 0 failed']);

	setRequestHandler(null);
});

test('downloadNow restores config files through the adapter and deletes them when B2 removes them', async () => {
	notices.length = 0;
	const b2 = makeMemoryB2([['bettersync/.obsidian/app.json', text('{"b":2}'), 'config-id']]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('config-download');
	configurePlugin(plugin);
	plugin.settings.opsSite = TEST_SITE;

	await plugin.commands[1].callback();

	assert.deepEqual(notices, ['BetterSync: Download complete: 1 downloaded, 0 deleted, 0 unchanged, 0 failed']);
	assert.equal(readText(plugin.app.vault.adapter.files.get('.obsidian/app.json')), '{"b":2}');
	assert.equal(plugin.app.vault.files.length, 0);

	b2.files.delete('bettersync/.obsidian/app.json');
	const headName = deviceHeadName();
	const head = JSON.parse(readText(b2.files.get(headName).data));
	head.v = 'after-config-delete';
	delete head.files['bettersync/.obsidian/app.json'];
	b2.files.get(headName).data = text(JSON.stringify(head));
	notices.length = 0;
	await plugin.commands[1].callback();

	assert.deepEqual(notices, ['BetterSync: Download complete: 0 downloaded, 1 deleted, 0 unchanged, 0 failed']);
	assert.equal(plugin.app.vault.adapter.files.has('.obsidian/app.json'), false);

	setRequestHandler(null);
});

test('config files are ignored when settings sync is disabled', async () => {
	notices.length = 0;
	const b2 = makeMemoryB2([['bettersync/.obsidian/app.json', text('{"c":3}'), 'config-id']]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('config-off');
	configurePlugin(plugin);
	plugin.settings.syncConfig = false;
	plugin.settings.knownRemotePaths = ['.obsidian/app.json'];
	plugin.settings.fileIds = { '.obsidian/app.json': 'config-id' };
	plugin.settings.syncedHashes = { 'config-id': hashBytes(text('{"old":true}')) };
	plugin.app.vault.adapter.files.set('.obsidian/app.json', text('{"local":true}'));

	await plugin.commands[0].callback();
	assert.deepEqual(notices, ['BetterSync: Upload complete: 0 uploaded, 0 deleted, 0 unchanged, 0 failed']);
	assert.equal(b2.files.has('bettersync/.obsidian/app.json'), true);

	notices.length = 0;
	await plugin.commands[1].callback();
	assert.deepEqual(notices, []);
	assert.ok(plugin.logs.includes('Remote head unchanged; sync skipped'));
	assert.equal(readText(plugin.app.vault.adapter.files.get('.obsidian/app.json')), '{"local":true}');
	assert.equal(b2.files.has('bettersync/.obsidian/app.json'), true);
	assert.deepEqual(plugin.settings.knownRemotePaths, ['.obsidian/app.json']);

	setRequestHandler(null);
});

test('syncNow keeps an unsynced config edit in a conflict copy', async () => {
	notices.length = 0;
	const base = '{"v":0}';
	const local = '{"v":1}';
	const remote = '{"v":2}';
	const b2 = makeMemoryB2([['bettersync/.obsidian/app.json', text(remote), 'config-id']]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('config-conflict');
	configurePlugin(plugin);
	plugin.settings.knownRemotePaths = ['.obsidian/app.json'];
	plugin.settings.fileIds = { '.obsidian/app.json': 'config-id' };
	plugin.settings.syncedHashes = { 'config-id': hashBytes(text(base)) };
	plugin.app.vault.adapter.files.set('.obsidian/app.json', text(local));

	await plugin.commands[0].callback();

	assert.deepEqual(notices, ['BetterSync: Upload complete: 1 uploaded, 0 deleted, 0 unchanged, 0 failed']);
	assert.equal(readText(b2.files.get('bettersync/.obsidian/app.json').data), local);
	const copy = [...plugin.app.vault.adapter.files.keys()]
		.find((path) => path.startsWith('.obsidian/app (conflict from B2 '));
	assert.ok(copy);
	assert.equal(readText(plugin.app.vault.adapter.files.get(copy)), remote);

	setRequestHandler(null);
});

test('syncNow skips remote work when the head is unchanged and nothing changed locally', async () => {
	notices.length = 0;
	const headToken = 'head-one';
	const b2 = makeMemoryB2([
		[deviceHeadName(), headWithManifest(headToken, 'note.txt', 'hello')],
		['bettersync/note.txt', 'hello', 'stable-id'],
	]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('head-skip-upload');
	configurePlugin(plugin);
	plugin.settings.opsSite = TEST_SITE;
	plugin.settings.headToken = headToken;
	plugin.settings.syncedAt = Date.now();
	plugin.settings.knownRemotePaths = ['note.txt'];
	plugin.settings.fileIds = { 'note.txt': 'stable-id' };
	plugin.settings.syncedHashes = { 'stable-id': hashBytes(text('hello')) };
	const file = new TFile('note.txt', text('hello'));
	file.stat.mtime = 0;
	plugin.app.vault.files.push(file);
	const before = [...b2.files.keys()];

	await plugin.commands[0].callback();

	assert.deepEqual(notices, []);
	assert.ok(plugin.logs.includes('Remote head unchanged; sync skipped'));
	assert.equal(listCount('bettersync/'), 0);
	assert.deepEqual([...b2.files.keys()], before);
	assert.equal(plugin.syncing, false);

	setRequestHandler(null);
});

test('downloadNow skips remote work when the head is unchanged and nothing changed locally', async () => {
	notices.length = 0;
	const headToken = 'head-one';
	const b2 = makeMemoryB2([
		[deviceHeadName(), headWithManifest(headToken, 'note.txt', 'remote')],
		['bettersync/note.txt', 'remote', 'stable-id'],
	]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('head-skip-download');
	configurePlugin(plugin);
	plugin.settings.opsSite = TEST_SITE;
	plugin.settings.headToken = headToken;
	plugin.settings.syncedAt = Date.now();
	plugin.settings.knownRemotePaths = ['note.txt'];
	plugin.settings.fileIds = { 'note.txt': 'stable-id' };
	plugin.settings.syncedHashes = { 'stable-id': hashBytes(text('remote')) };
	const file = new TFile('note.txt', text('remote'));
	file.stat.mtime = 0;
	plugin.app.vault.files.push(file);

	await plugin.commands[1].callback();

	assert.deepEqual(notices, []);
	assert.ok(plugin.logs.includes('Remote head unchanged; sync skipped'));
	assert.equal(listCount('bettersync/'), 0);
	assert.equal(readText(file.data), 'remote');

	setRequestHandler(null);
});

test('periodic compaction rebuilds the head from a full listing and compacts the log', async () => {
	notices.length = 0;
	const headToken = 'stale-head';
	const hash = hashBytes(text('hello'));
	const opsName = `bettersync/.bettersync-ops/${TEST_SITE}.json`;
	const ops = {
		s: TEST_SITE,
		q: 3,
		o: [
			{ t: 1000, s: TEST_SITE, q: 1, k: 'put', id: 'stable-id', p: 'note.txt', h: hash },
			{ t: 2000, s: TEST_SITE, q: 2, k: 'move', id: 'stable-id', p: 'note.txt', f: 'old.txt' },
			{ t: 3000, s: TEST_SITE, q: 3, k: 'put', id: 'stable-id', p: 'note.txt', h: hash },
		],
	};
	const b2 = makeMemoryB2([
		[deviceHeadName(), JSON.stringify({ v: headToken })],
		['bettersync/note.txt', 'hello', 'stable-id'],
		[opsName, JSON.stringify(ops)],
	]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('compact-due');
	configurePlugin(plugin);
	plugin.settings.opsSite = TEST_SITE;
	plugin.settings.headToken = headToken;
	plugin.settings.lastCompactedAt = 0;
	plugin.settings.syncedAt = Date.now();
	plugin.settings.knownRemotePaths = ['note.txt'];
	plugin.settings.fileIds = { 'note.txt': 'stable-id' };
	plugin.settings.syncedHashes = { 'stable-id': hash };
	const file = new TFile('note.txt', text('hello'));
	file.stat.mtime = 0;
	plugin.app.vault.files.push(file);

	await plugin.commands[0].callback();

	assert.deepEqual(notices, []);
	assert.ok(plugin.logs.includes('Remote head unchanged; sync skipped'));
	assert.ok(plugin.logs.includes('Compacting logs'));
	assert.ok(plugin.logs.includes('Compacted operation log: 2 operations removed'));
	const compacted = JSON.parse(readText(b2.files.get(opsName).data));
	assert.equal(compacted.q, 3);
	assert.deepEqual(compacted.o.map((op) => op.q), [3]);
	const head = JSON.parse(readText(b2.files.get(deviceHeadName()).data));
	assert.notEqual(head.v, headToken);
	assert.equal(head.files['bettersync/note.txt'].i, 'stable-id');
	assert.ok(head.files[opsName]);
	assert.ok(plugin.settings.lastCompactedAt > 0);

	setRequestHandler(null);
});

test('compaction waits until its interval has passed', async () => {
	notices.length = 0;
	const headToken = 'head-one';
	const opsName = `bettersync/.bettersync-ops/${TEST_SITE}.json`;
	const ops = {
		s: TEST_SITE,
		q: 2,
		o: [
			{ t: 1000, s: TEST_SITE, q: 1, k: 'put', id: 'stable-id', p: 'note.txt', h: hashOf('hello') },
			{ t: 2000, s: TEST_SITE, q: 2, k: 'put', id: 'stable-id', p: 'note.txt', h: hashOf('hello') },
		],
	};
	const b2 = makeMemoryB2([
		[deviceHeadName(), headWithManifest(headToken, 'note.txt', 'hello')],
		['bettersync/note.txt', 'hello', 'stable-id'],
		[opsName, JSON.stringify(ops)],
	]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('compact-not-due');
	configurePlugin(plugin);
	plugin.settings.opsSite = TEST_SITE;
	plugin.settings.headToken = headToken;
	plugin.settings.lastCompactedAt = Date.now();
	plugin.settings.syncedAt = Date.now();
	plugin.settings.knownRemotePaths = ['note.txt'];
	plugin.settings.fileIds = { 'note.txt': 'stable-id' };
	plugin.settings.syncedHashes = { 'stable-id': hashBytes(text('hello')) };
	const file = new TFile('note.txt', text('hello'));
	file.stat.mtime = 0;
	plugin.app.vault.files.push(file);

	await plugin.commands[0].callback();

	assert.deepEqual(notices, []);
	assert.ok(plugin.logs.includes('Remote head unchanged; sync skipped'));
	assert.ok(!plugin.logs.includes('Compacting logs'));
	assert.deepEqual(JSON.parse(readText(b2.files.get(opsName).data)).o.map((op) => op.q), [1, 2]);
	assert.equal(JSON.parse(readText(b2.files.get(deviceHeadName()).data)).v, headToken);

	setRequestHandler(null);
});

test('the compact command rewrites the operation log and head on demand', async () => {
	notices.length = 0;
	const headToken = 'head-one';
	const opsName = `bettersync/.bettersync-ops/${TEST_SITE}.json`;
	const ops = {
		s: TEST_SITE,
		q: 2,
		o: [
			{ t: 1000, s: TEST_SITE, q: 1, k: 'put', id: 'stable-id', p: 'note.txt', h: hashOf('hello') },
			{ t: 2000, s: TEST_SITE, q: 2, k: 'put', id: 'stable-id', p: 'note.txt', h: hashOf('hello') },
		],
	};
	const b2 = makeMemoryB2([
		[deviceHeadName(), headWithManifest(headToken, 'note.txt', 'hello')],
		['bettersync/note.txt', 'hello', 'stable-id'],
		[opsName, JSON.stringify(ops)],
	]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('compact-command');
	configurePlugin(plugin);
	plugin.settings.opsSite = TEST_SITE;
	plugin.settings.headToken = headToken;

	await plugin.commands[4].callback();

	assert.deepEqual(notices, []);
	assert.ok(plugin.logs.includes('Compaction complete'));
	assert.deepEqual(JSON.parse(readText(b2.files.get(opsName).data)).o.map((op) => op.q), [2]);
	assert.notEqual(JSON.parse(readText(b2.files.get(deviceHeadName()).data)).v, headToken);
	assert.equal(plugin.syncing, false);

	setRequestHandler(null);
});

test('a head without a manifest triggers one full sync to build the manifest', async () => {
	notices.length = 0;
	const headToken = 'legacy-head';
	const b2 = makeMemoryB2([
		[deviceHeadName(), JSON.stringify({ v: headToken })],
		['bettersync/note.txt', 'hello', 'stable-id'],
	]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('manifest-migration');
	configurePlugin(plugin);
	plugin.settings.opsSite = TEST_SITE;
	plugin.settings.headToken = headToken;
	plugin.settings.syncedAt = Date.now();
	plugin.settings.knownRemotePaths = ['note.txt'];
	plugin.settings.fileIds = { 'note.txt': 'stable-id' };
	plugin.settings.syncedHashes = { 'stable-id': hashBytes(text('hello')) };
	const file = new TFile('note.txt', text('hello'));
	file.stat.mtime = 0;
	plugin.app.vault.files.push(file);

	await plugin.commands[0].callback();

	assert.deepEqual(notices, ['BetterSync: Upload complete: 0 uploaded, 0 deleted, 1 unchanged, 0 failed']);
	assert.equal(listCount('bettersync/'), 1);
	const head = JSON.parse(readText(b2.files.get(deviceHeadName()).data));
	assert.ok(head.files['bettersync/note.txt']);

	notices.length = 0;
	requests.length = 0;
	await plugin.commands[0].callback();
	assert.deepEqual(notices, []);
	assert.equal(listCount('bettersync/'), 0);

	setRequestHandler(null);
});

test('a legacy shared head migrates to a per-device head once', async () => {
	notices.length = 0;
	const headToken = 'legacy-head';
	const b2 = makeMemoryB2([
		['bettersync/.bettersync-head/head.json', headWithManifest(headToken, 'note.txt', 'hello')],
		['bettersync/note.txt', 'hello', 'stable-id'],
	]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('legacy-head-migration');
	configurePlugin(plugin);
	plugin.settings.opsSite = TEST_SITE;
	plugin.settings.headToken = headToken;
	plugin.settings.syncedAt = Date.now();
	plugin.settings.knownRemotePaths = ['note.txt'];
	plugin.settings.fileIds = { 'note.txt': 'stable-id' };
	plugin.settings.syncedHashes = { 'stable-id': hashBytes(text('hello')) };
	const file = new TFile('note.txt', text('hello'));
	file.stat.mtime = 0;
	plugin.app.vault.files.push(file);

	await plugin.commands[0].callback();

	assert.deepEqual(notices, ['BetterSync: Upload complete: 0 uploaded, 0 deleted, 1 unchanged, 0 failed']);
	assert.ok(b2.files.has(deviceHeadName()));
	assert.notEqual(plugin.settings.headToken, headToken);

	notices.length = 0;
	await plugin.commands[0].callback();
	assert.deepEqual(notices, []);
	assert.ok(plugin.logs.includes('Remote head unchanged; sync skipped'));

	setRequestHandler(null);
});

test('a local edit runs sync despite an unchanged head and bumps the head for other vaults', async () => {
	notices.length = 0;
	const headToken = 'head-one';
	const b2 = makeMemoryB2([
		[deviceHeadName(), headWithManifest(headToken, 'note.txt', 'base')],
		['bettersync/note.txt', 'base', 'stable-id'],
	]);
	setRequestHandler(b2.handler);
	const first = await makePlugin('head-edit-first');
	const second = await makePlugin('head-edit-second');
	for (const plugin of [first, second]) {
		configurePlugin(plugin);
		plugin.settings.headToken = headToken;
		plugin.settings.syncedAt = Date.now() - 10_000;
		plugin.settings.knownRemotePaths = ['note.txt'];
		plugin.settings.fileIds = { 'note.txt': 'stable-id' };
		plugin.settings.syncedHashes = { 'stable-id': hashBytes(text('base')) };
		const file = new TFile('note.txt', text('base'));
		file.stat.mtime = 0;
		plugin.app.vault.files.push(file);
	}
	first.settings.opsSite = TEST_SITE;
	second.settings.opsSite = 'other-site';

	first.app.vault.files[0].data = text('from first');
	first.app.vault.files[0].stat.mtime = Date.now() + 10_000;
	await first.commands[0].callback();

	assert.deepEqual(notices, ['BetterSync: Upload complete: 1 uploaded, 0 deleted, 0 unchanged, 0 failed']);
	assert.notEqual(first.settings.headToken, headToken);
	assert.equal(JSON.parse(readText(b2.files.get(deviceHeadName()).data)).v,
		first.settings.headToken);

	notices.length = 0;
	await second.commands[1].callback();
	assert.deepEqual(notices, ['BetterSync: Download complete: 1 downloaded, 0 deleted, 0 unchanged, 0 failed']);
	assert.equal(readText(second.app.vault.files[0].data), 'from first');
	assert.equal(second.settings.headToken, first.settings.headToken);

	notices.length = 0;
	await second.commands[1].callback();
	assert.deepEqual(notices, []);
	assert.ok(second.logs.includes('Remote head unchanged; sync skipped'));

	setRequestHandler(null);
});

test('a changed head uses its manifest to download without listing the bucket', async () => {
	notices.length = 0;
	const b2 = makeMemoryB2([
		[deviceHeadName(), JSON.stringify({ v: 'head-one' })],
		['bettersync/note.txt', 'base', 'stable-id'],
	]);
	setRequestHandler(b2.handler);
	const first = await makePlugin('manifest-writer');
	configurePlugin(first);
	first.settings.opsSite = TEST_SITE;
	first.settings.headToken = 'head-one';
	first.settings.knownRemotePaths = ['note.txt'];
	first.settings.fileIds = { 'note.txt': 'stable-id' };
	first.settings.syncedHashes = { 'stable-id': hashBytes(text('base')) };
	const firstFile = new TFile('note.txt', text('base'));
	firstFile.stat.mtime = 0;
	first.app.vault.files.push(firstFile);
	first.app.vault.files[0].data = text('from first');
	first.app.vault.files[0].stat.mtime = Date.now() + 10_000;

	await first.commands[0].callback();
	assert.deepEqual(notices, ['BetterSync: Upload complete: 1 uploaded, 0 deleted, 0 unchanged, 0 failed']);

	const second = await makePlugin('manifest-reader');
	configurePlugin(second);
	second.settings.opsSite = 'reader-site';
	second.settings.headToken = 'head-one';
	second.settings.syncedAt = Date.now();
	second.settings.knownRemotePaths = ['note.txt'];
	second.settings.fileIds = { 'note.txt': 'stable-id' };
	second.settings.syncedHashes = { 'stable-id': hashBytes(text('base')) };
	const secondFile = new TFile('note.txt', text('base'));
	secondFile.stat.mtime = 0;
	second.app.vault.files.push(secondFile);
	requests.length = 0;
	notices.length = 0;

	await second.commands[1].callback();

	assert.deepEqual(notices, ['BetterSync: Download complete: 1 downloaded, 0 deleted, 0 unchanged, 0 failed']);
	assert.equal(readText(secondFile.data), 'from first');
	assert.equal(second.settings.headToken, first.settings.headToken);
	assert.equal(listCount('bettersync/'), 0);

	setRequestHandler(null);
});

test('concurrent devices keep separate heads and combine their tokens', async () => {
	notices.length = 0;
	const b2 = makeMemoryB2([['bettersync/note.txt', 'base', 'stable-id']]);
	setRequestHandler(b2.handler);
	const a = await makePlugin('head-device-a');
	const b = await makePlugin('head-device-b');
	for (const plugin of [a, b]) {
		configurePlugin(plugin);
		plugin.settings.knownRemotePaths = ['note.txt'];
		plugin.settings.fileIds = { 'note.txt': 'stable-id' };
		plugin.settings.syncedHashes = { 'stable-id': hashBytes(text('base')) };
		const file = new TFile('note.txt', text('base'));
		file.stat.mtime = 0;
		plugin.app.vault.files.push(file);
	}
	a.settings.opsSite = 'device-a';
	b.settings.opsSite = 'device-b';

	a.app.vault.files[0].data = text('from a');
	a.app.vault.files[0].stat.mtime = Date.now() + 10_000;
	await a.commands[0].callback();
	const tokenA = JSON.parse(readText(b2.files.get(deviceHeadName('device-a')).data)).v;
	assert.equal(a.settings.headToken, tokenA);

	b.app.vault.files[0].data = text('from b');
	b.app.vault.files[0].stat.mtime = Date.now() + 20_000;
	await b.commands[0].callback();
	const tokenB = JSON.parse(readText(b2.files.get(deviceHeadName('device-b')).data)).v;
	assert.equal(JSON.parse(readText(b2.files.get(deviceHeadName('device-a')).data)).v, tokenA);
	assert.ok(b.settings.headToken.includes(tokenA));
	assert.ok(b.settings.headToken.includes(tokenB));
	assert.notEqual(tokenA, tokenB);

	const c = await makePlugin('head-device-c');
	configurePlugin(c);
	c.settings.opsSite = 'device-c';
	c.settings.headToken = b.settings.headToken;
	c.settings.syncedAt = Date.now();
	c.settings.knownRemotePaths = ['note.txt'];
	c.settings.fileIds = { 'note.txt': 'stable-id' };
	c.settings.syncedHashes = { 'stable-id': hashBytes(text('base')) };
	const cFile = new TFile('note.txt', text('base'));
	cFile.stat.mtime = 0;
	c.app.vault.files.push(cFile);
	requests.length = 0;
	notices.length = 0;

	await c.commands[1].callback();

	assert.equal(listCount('bettersync/'), 1);
	assert.equal(readText(cFile.data), 'from b');

	setRequestHandler(null);
});

test('a failed download keeps the old head and retries on the next run', async () => {
	notices.length = 0;
	const b2 = makeMemoryB2([
		[deviceHeadName(), headWithManifest('head-two', 'note.txt', 'remote')],
		['bettersync/note.txt', 'remote', 'stable-id'],
	]);
	const failing = async (options) => {
		if (options.url.startsWith('https://download.example/file/test-bucket/')
			&& options.url.includes('note.txt')) {
			return { status: 500, json: {} };
		}
		return b2.handler(options);
	};
	failing.handlesHead = true;
	setRequestHandler(failing);
	const plugin = await makePlugin('head-retry');
	configurePlugin(plugin);
	plugin.settings.opsSite = TEST_SITE;
	plugin.settings.headToken = 'head-one';
	plugin.settings.syncedAt = Date.now();

	await plugin.commands[1].callback();

	assert.deepEqual(notices, ['BetterSync: Download complete: 0 downloaded, 0 deleted, 0 unchanged, 1 failed']);
	assert.equal(plugin.settings.headToken, 'head-one');
	assert.equal(plugin.settings.syncedAt, 0);

	setRequestHandler(b2.handler);
	notices.length = 0;
	await plugin.commands[1].callback();

	assert.deepEqual(notices, ['BetterSync: Download complete: 1 downloaded, 0 deleted, 0 unchanged, 0 failed']);
	assert.equal(listCount('bettersync/'), 1);
	assert.equal(plugin.settings.headToken, 'head-two');
	assert.equal(readText(plugin.app.vault.files[0].data), 'remote');

	plugin.app.vault.files[0].stat.mtime = 0;
	notices.length = 0;
	await plugin.commands[1].callback();
	assert.deepEqual(notices, []);
	assert.ok(plugin.logs.includes('Remote head unchanged; sync skipped'));

	setRequestHandler(null);
});

test('syncNow stores binary files as blobs and reuses them across paths', async () => {
	notices.length = 0;
	const bytes = new Uint8Array([0, 1, 2, 3, 255]).buffer;
	const hash = hashBytes(bytes);
	const pointer = JSON.stringify({ b: hash });
	const blobName = `bettersync/.bettersync-blobs/${hash}`;
	const b2 = makeMemoryB2();
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('blobs-upload');
	configurePlugin(plugin);
	plugin.app.vault.files.push(
		new TFile('a.png', bytes),
		new TFile('b.png', bytes),
	);

	await plugin.commands[0].callback();

	assert.deepEqual(notices, ['BetterSync: Upload complete: 2 uploaded, 0 deleted, 0 unchanged, 0 failed']);
	assert.equal(b2.files.has(blobName), true);
	assert.equal(readBytes(b2.files.get(blobName).data).equals(Buffer.from(bytes)), true);
	for (const path of ['a.png', 'b.png']) {
		const entry = b2.files.get(`bettersync/${path}`);
		assert.equal(readText(entry.data), pointer);
		assert.equal(entry.blobHash, hash);
		assert.ok(entry.id);
	}
	const blobUploads = requests.filter((request) => request.url === 'https://upload.example'
		&& request.headers['X-Bz-File-Name'] === encodeURIComponent(blobName));
	assert.equal(blobUploads.length, 1);
	const pointerUploads = requests.filter((request) => request.url === 'https://upload.example'
		&& request.headers['X-Bz-Info-betterSync-Blob'] === hash);
	assert.equal(pointerUploads.length, 2);
	assert.equal(pointerUploads[0].headers['X-Bz-Info-betterSync-Id'], plugin.settings.fileIds['a.png']);

	notices.length = 0;
	await plugin.commands[0].callback();
	assert.deepEqual(notices, ['BetterSync: Upload complete: 0 uploaded, 0 deleted, 2 unchanged, 0 failed']);
	assert.equal([...b2.files.keys()].filter((name) => name.startsWith('bettersync/.bettersync-blobs/')).length, 1);

	setRequestHandler(null);
});

test('syncNow migrates an inline binary file to a blob pointer', async () => {
	notices.length = 0;
	const bytes = new Uint8Array([7, 8, 9]).buffer;
	const hash = hashBytes(bytes);
	const b2 = makeMemoryB2([['bettersync/old.png', bytes, 'stable-id']]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('blobs-migrate');
	configurePlugin(plugin);
	plugin.settings.knownRemotePaths = ['old.png'];
	plugin.settings.fileIds = { 'old.png': 'stable-id' };
	plugin.settings.syncedHashes = { 'stable-id': hash };
	plugin.app.vault.files.push(new TFile('old.png', bytes));

	await plugin.commands[0].callback();

	assert.deepEqual(notices, ['BetterSync: Upload complete: 1 uploaded, 0 deleted, 0 unchanged, 0 failed']);
	const pointer = b2.files.get('bettersync/old.png');
	assert.equal(readText(pointer.data), JSON.stringify({ b: hash }));
	assert.equal(pointer.blobHash, hash);
	assert.equal(b2.files.has(`bettersync/.bettersync-blobs/${hash}`), true);

	setRequestHandler(null);
});

test('syncNow retires an old blob when a binary file changes', async () => {
	notices.length = 0;
	const oldBytes = new Uint8Array([1, 1, 1]).buffer;
	const newBytes = new Uint8Array([2, 2, 2]).buffer;
	const oldHash = hashBytes(oldBytes);
	const newHash = hashBytes(newBytes);
	const b2 = makeMemoryB2([
		['bettersync/one.png', JSON.stringify({ b: oldHash }), 'id-one', oldHash],
		[`bettersync/.bettersync-blobs/${oldHash}`, oldBytes],
	]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('blobs-change');
	configurePlugin(plugin);
	plugin.settings.knownRemotePaths = ['one.png'];
	plugin.settings.fileIds = { 'one.png': 'id-one' };
	plugin.settings.syncedHashes = { 'id-one': oldHash };
	const file = new TFile('one.png', oldBytes);
	plugin.app.vault.files.push(file);
	file.data = newBytes;

	await plugin.commands[0].callback();

	assert.equal(b2.files.get('bettersync/one.png').blobHash, newHash);
	assert.equal(b2.files.has(`bettersync/.bettersync-blobs/${oldHash}`), false);
	assert.equal(b2.files.has(`bettersync/.bettersync-blobs/${newHash}`), true);
	assert.deepEqual(notices, ['BetterSync: Upload complete: 1 uploaded, 0 deleted, 0 unchanged, 0 failed']);

	setRequestHandler(null);
});

test('downloadNow restores binary content from a blob pointer and skips it when unchanged', async () => {
	notices.length = 0;
	const bytes = new Uint8Array([9, 8, 7, 0, 255]).buffer;
	const hash = hashBytes(bytes);
	const b2 = makeMemoryB2([
		['bettersync/image.png', JSON.stringify({ b: hash }), 'stable-image', hash],
		[`bettersync/.bettersync-blobs/${hash}`, bytes],
	]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('blobs-download');
	configurePlugin(plugin);

	await plugin.commands[1].callback();

	const file = plugin.app.vault.files.find((entry) => entry.path === 'image.png');
	assert.ok(file);
	assert.equal(readBytes(file.data).equals(Buffer.from(bytes)), true);
	assert.deepEqual(notices, ['BetterSync: Download complete: 1 downloaded, 0 deleted, 0 unchanged, 0 failed']);
	assert.equal(plugin.settings.syncedHashes['stable-image'], hash);
	const blobDownloads = requests.filter((request) => request.url.includes(`.bettersync-blobs/${hash}`));
	assert.equal(blobDownloads.length, 1);

	notices.length = 0;
	await plugin.commands[1].callback();
	assert.deepEqual(notices, ['BetterSync: Download complete: 0 downloaded, 0 deleted, 1 unchanged, 0 failed']);

	setRequestHandler(null);
});

test('syncNow removes a blob only after its last pointer is deleted', async () => {
	notices.length = 0;
	const bytes = new Uint8Array([4, 5, 6]).buffer;
	const hash = hashBytes(bytes);
	const pointer = JSON.stringify({ b: hash });
	const blobName = `bettersync/.bettersync-blobs/${hash}`;
	const b2 = makeMemoryB2([
		['bettersync/a.png', pointer, 'id-a', hash],
		['bettersync/b.png', pointer, 'id-b', hash],
		[blobName, bytes],
	]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('blobs-delete');
	configurePlugin(plugin);
	plugin.settings.knownRemotePaths = ['a.png', 'b.png'];
	plugin.settings.fileIds = { 'a.png': 'id-a', 'b.png': 'id-b' };
	plugin.settings.syncedHashes = { 'id-a': hash, 'id-b': hash };

	await plugin.commands[0].callback();

	assert.equal(b2.files.has('bettersync/a.png'), false);
	assert.equal(b2.files.has('bettersync/b.png'), false);
	assert.equal(b2.files.has(blobName), false);
	assert.deepEqual(notices, ['BetterSync: Upload complete: 0 uploaded, 2 deleted, 0 unchanged, 0 failed']);

	setRequestHandler(null);
});

test('downloadNow preserves an unsynced binary edit while restoring the blob', async () => {
	notices.length = 0;
	const base = new Uint8Array([1, 2]).buffer;
	const local = new Uint8Array([5, 6]).buffer;
	const remote = new Uint8Array([3, 4]).buffer;
	const remoteHash = hashBytes(remote);
	const b2 = makeMemoryB2([
		['bettersync/data.png', JSON.stringify({ b: remoteHash }), 'stable-data', remoteHash],
		[`bettersync/.bettersync-blobs/${remoteHash}`, remote],
	]);
	setRequestHandler(b2.handler);
	const plugin = await makePlugin('blobs-conflict');
	configurePlugin(plugin);
	plugin.settings.knownRemotePaths = ['data.png'];
	plugin.settings.fileIds = { 'data.png': 'stable-data' };
	plugin.settings.syncedHashes = { 'stable-data': hashBytes(base) };
	plugin.app.vault.files.push(new TFile('data.png', local));

	await plugin.commands[1].callback();

	const original = plugin.app.vault.files.find((entry) => entry.path === 'data.png');
	assert.equal(readBytes(original.data).equals(Buffer.from(remote)), true);
	const conflict = plugin.app.vault.files.find((entry) => entry.path.includes('(conflict from local'));
	assert.ok(conflict);
	assert.equal(readBytes(conflict.data).equals(Buffer.from(local)), true);
	assert.deepEqual(notices, ['BetterSync: Download complete: 1 downloaded, 0 deleted, 0 unchanged, 0 failed']);

	setRequestHandler(null);
});
