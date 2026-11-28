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
const hashOf = (text) => createHash('sha1').update(text).digest('hex');

const setRequestHandler = (handler) => {
	requestHandler = handler;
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
		const body = Buffer.concat(bodyChunks).toString();
		requests.push({
			url: target,
			method: options.method ?? 'GET',
			headers: options.headers ?? {},
			body,
		});
		const result = await requestHandler(requests.at(-1));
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
const toArrayBuffer = (value) => {
	const bytes = Buffer.from(value, 'utf8');
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
};

// A small in-memory B2 backend so two plugin instances can share one bucket.
const makeMemoryB2 = (initial = []) => {
	const files = new Map();
	let nextFileId = 1;
	for (const [name, content, id] of initial) {
		files.set(name, {
			data: toArrayBuffer(content),
			fileId: `file-${nextFileId++}`,
			...(id ? { id } : {}),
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
					contentSha1: hashOf(readText(entry.data)),
					size: entry.data.byteLength,
					...(entry.id ? { fileInfo: { 'bettersync-id': entry.id } } : {}),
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
				data: toArrayBuffer(options.body),
				fileId: `file-${nextFileId++}`,
				...(options.headers['X-Bz-Info-betterSync-Id']
					? { id: options.headers['X-Bz-Info-betterSync-Id'] }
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
	return { files, handler };
};

const configurePlugin = (plugin, prefix = 'bettersync') => {
	plugin.settings.bucket = 'test-bucket';
	plugin.settings.keyId = 'key-id';
	plugin.settings.applicationKey = 'application-key';
	plugin.settings.prefix = prefix;
	plugin.settings.knownRemoteScope = 'test-bucket/bettersync';
};

test('plugin registers ribbon, command, view and settings on load', async () => {
	const plugin = await makePlugin();
	assert.equal(plugin.ribbonIcons.length, 1);
	assert.equal(plugin.commands.length, 4);
	assert.equal(plugin.commands[0].id, 'sync-now');
	assert.equal(plugin.commands[1].id, 'download-now');
	assert.equal(plugin.commands[2].id, 'show-sync-panel');
	assert.equal(plugin.commands[3].id, 'test-b2-connection');
	assert.equal(plugin.views[0].type, VIEW_TYPE_BETTERSYNC);
	assert.equal(plugin.settingTabs.length, 1);
	assert.equal(plugin.ribbonIcons[0].el.getAttribute('aria-label'), 'BetterSync: idle');
	assert.equal(plugin.app.workspace.rightLeaf.viewState.type, VIEW_TYPE_BETTERSYNC);
	assert.equal(plugin.app.workspace.rightLeaf.revealed, true);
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
	assert.equal(requests.length, 5);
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
	plugin.app.vault.files.push(new TFile('new.txt', hello));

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

	assert.equal(requests.length, 4);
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

test('settings tab exposes the four B2 fields', async () => {
	const plugin = await makePlugin();
	const tab = plugin.settingTabs[0];
	tab.display();

	assert.deepEqual(tab.containerEl.settings.map((setting) => setting.name), [
		'Bucket',
		'Key ID',
		'Application key',
		'Remote prefix',
	]);
	assert.equal(tab.containerEl.settings[2].texts[0].inputEl.type, 'password');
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
	assert.equal(b2.files.size, 3);
	assert.ok(b2.files.has('bettersync/.bettersync-crdt/stable-id.json'));
	assert.ok([...b2.files.keys()].some((name) => name.startsWith('bettersync/.bettersync-ops/')));
	assert.equal(readText(b2.files.get('bettersync/note.md').data), 'base');
	assert.ok(plugin.settings.crdtDocs['stable-id']);
	assert.equal(plugin.settings.crdtDocHashes['stable-id'], hashOf(plugin.settings.crdtDocs['stable-id']));

	notices.length = 0;
	await plugin.commands[0].callback();
	assert.deepEqual(notices, ['BetterSync: Upload complete: 0 uploaded, 0 deleted, 1 unchanged, 0 failed']);
	assert.equal(b2.files.size, 3);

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
	assert.equal(b2.files.size, 2);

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
	plugin.app.vault.files.push(new TFile('note.txt', text('base')));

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
	assert.ok(two.logs.includes('Deleted: note.txt (remote delete)'));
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
