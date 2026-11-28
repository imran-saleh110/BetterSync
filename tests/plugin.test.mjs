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

const { BetterSyncPlugin, notices, TFile, makeApp, makeManifest, VIEW_TYPE_BETTERSYNC } =
	await import('./.build/plugin.js');

const makePlugin = async () => {
	const plugin = new BetterSyncPlugin(makeApp(), makeManifest());
	await plugin.onload();
	return plugin;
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
				json: { files: [{ fileName: 'bettersync/note.md', fileId: 'note-file-id', contentSha1: helloHash, size: 5 }] },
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
		{ path: 'note.md', data: new TextEncoder().encode('hello').buffer },
		{ path: 'new.md', data: new TextEncoder().encode('world').buffer },
	);

	await plugin.commands[0].callback();

	const uploadRequest = requests.find((request) => request.url === 'https://upload.example');
	assert.equal(requests.length, 4);
	assert.ok(requests.every((request) => request.headers.Authorization));
	assert.equal(uploadRequest.headers['X-Bz-File-Name'], 'bettersync%2Fnew.md');
	assert.equal(uploadRequest.headers['X-Bz-Content-Sha1'], worldHash);
	assert.match(uploadRequest.headers['X-Bz-Info-betterSync-Id'], /^[0-9a-f-]{36}$/);
	assert.deepEqual(notices, ['BetterSync: Upload complete: 1 uploaded, 0 deleted, 1 unchanged, 0 failed']);
	assert.deepEqual(plugin.logs, [
		'Reading remote file list',
		'Remote file list: 1 files',
		'Preparing upload',
		'Uploading files',
		'Uploaded: new.md',
		'Deleting removed files from B2',
		'Upload complete: 1 uploaded, 0 deleted, 1 unchanged, 0 failed',
	]);
	assert.deepEqual(plugin.settings.knownRemotePaths, ['note.md', 'new.md']);
	assert.equal(plugin.settings.knownRemoteScope, 'test-bucket/bettersync');
	assert.deepEqual(Object.keys(plugin.settings.fileIds).sort(), ['new.md', 'note.md']);
	assert.equal(plugin.settings.fileIds['new.md'], uploadRequest.headers['X-Bz-Info-betterSync-Id']);
	assert.equal(Object.keys(plugin.settings.syncedHashes).length, 2);
	assert.equal(plugin.settings.syncedHashes[plugin.settings.fileIds['note.md']], helloHash);
	assert.equal(plugin.settings.syncedHashes[plugin.settings.fileIds['new.md']], worldHash);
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
					files: [{ fileName: 'bettersync/old.md', fileId: 'old-file-id', contentSha1: helloHash, size: 5 }],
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
	plugin.settings.knownRemotePaths = ['old.md'];
	plugin.settings.knownRemoteScope = 'test-bucket/bettersync';
	plugin.settings.fileIds = { 'old.md': 'stable-id' };
	plugin.app.vault.files.push(new TFile('new.md', hello));

	await plugin.commands.find((entry) => entry.id === 'sync-now').callback();

	const uploadRequest = requests.find((request) => request.url === 'https://upload.example');
	const deleteRequest = requests.find((request) => request.url.endsWith('b2_delete_file_version'));
	assert.equal(uploadRequest.headers['X-Bz-Info-betterSync-Id'], 'stable-id');
	assert.deepEqual(JSON.parse(deleteRequest.body), { fileName: 'bettersync/old.md', fileId: 'old-file-id' });
	assert.ok(plugin.logs.includes('Renamed: old.md -> new.md'));
	assert.deepEqual(notices, ['BetterSync: Upload complete: 1 uploaded, 1 deleted, 0 unchanged, 0 failed']);
	assert.deepEqual(plugin.settings.knownRemotePaths, ['new.md']);
	assert.deepEqual(plugin.settings.fileIds, { 'new.md': 'stable-id' });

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
				json: { files: [{ fileName: 'bettersync/note.md', fileId: 'remote-file-id', contentSha1: remoteHash, size: 6, fileInfo: { 'bettersync-id': 'stable-id' } }] },
			};
		}
		if (options.url === 'https://api.example/b2api/v3/b2_get_upload_url') {
			return { status: 200, json: { uploadUrl: 'https://upload.example', authorizationToken: 'upload-token' } };
		}
		if (options.url.startsWith('https://download.example/file/test-bucket/bettersync/note.md')) {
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
	plugin.settings.knownRemotePaths = ['note.md'];
	plugin.settings.knownRemoteScope = 'test-bucket/bettersync';
	plugin.settings.fileIds = { 'note.md': 'stable-id' };
	plugin.settings.syncedHashes = { 'stable-id': baseHash };
	plugin.app.vault.files.push(new TFile('note.md', localData));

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
	assert.deepEqual(plugin.settings.knownRemotePaths, ['note.md']);
	assert.deepEqual(Object.keys(plugin.settings.fileIds), ['note.md']);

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
						{ fileName: 'bettersync/same.md', fileId: 'same-file-id', contentSha1: helloHash, size: 5 },
						{ fileName: 'bettersync/gone.md', fileId: 'gone-file-id', contentSha1: helloHash, size: 5 },
						{ fileName: 'bettersync/unindexed.md', fileId: 'unindexed-file-id', contentSha1: helloHash, size: 5 },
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
	plugin.settings.knownRemotePaths = ['gone.md'];
	plugin.settings.knownRemoteScope = 'test-bucket/bettersync';
	plugin.app.vault.files.push(new TFile('same.md', hello));

	const command = plugin.commands.find((entry) => entry.id === 'sync-now');
	await command.callback();

	const deleteRequests = requests.filter((request) => request.url.endsWith('b2_delete_file_version'));
	assert.equal(deleteRequests.length, 1);
	assert.deepEqual(JSON.parse(deleteRequests[0].body), { fileName: 'bettersync/gone.md', fileId: 'gone-file-id' });
	assert.deepEqual(notices, ['BetterSync: Upload complete: 0 uploaded, 1 deleted, 1 unchanged, 0 failed']);
	assert.deepEqual(plugin.logs, [
		'Reading remote file list',
		'Remote file list: 3 files',
		'Preparing upload',
		'Uploading files',
		'Deleting removed files from B2',
		'Deleted from B2: gone.md',
		'Upload complete: 0 uploaded, 1 deleted, 1 unchanged, 0 failed',
	]);
	assert.deepEqual(plugin.settings.knownRemotePaths, ['same.md']);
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
				json: { files: [{ fileName: 'bettersync/same.md', fileId: 'same-file-id', contentSha1: helloHash, size: 5 }] },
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
	plugin.settings.knownRemotePaths = ['old.md'];
	plugin.settings.knownRemoteScope = 'other-bucket/old-prefix';
	plugin.settings.fileIds = { 'old.md': 'stale-id' };
	plugin.settings.syncedHashes = { 'stale-id': helloHash };
	plugin.app.vault.files.push(new TFile('same.md', hello));

	const command = plugin.commands.find((entry) => entry.id === 'sync-now');
	await command.callback();

	assert.equal(requests.some((request) => request.url.endsWith('b2_delete_file_version')), false);
	assert.deepEqual(plugin.settings.knownRemotePaths, ['same.md']);
	assert.equal(plugin.settings.knownRemoteScope, 'test-bucket/bettersync');
	assert.equal(plugin.settings.fileIds['old.md'], undefined);
	assert.ok(plugin.settings.fileIds['same.md']);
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
						{ fileName: 'bettersync/same.md', fileId: 'same-file-id', contentSha1: helloHash, size: 5 },
						{ fileName: 'bettersync/changed.md', fileId: 'changed-file-id', contentSha1: worldHash, size: 5 },
						{ fileName: 'bettersync/folder/new.md', fileId: 'new-file-id', contentSha1: worldHash, size: 5 },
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
		new TFile('same.md', new TextEncoder().encode('hello').buffer),
		new TFile('changed.md', new TextEncoder().encode('hello').buffer),
	);

	const command = plugin.commands.find((entry) => entry.id === 'download-now');
	await command.callback();

	assert.equal(requests.length, 4);
	assert.deepEqual(notices, ['BetterSync: Download complete: 2 downloaded, 0 deleted, 1 unchanged, 0 failed']);
	assert.deepEqual(plugin.logs, [
		'Reading remote file list',
		'Remote file list: 3 files',
		'Downloading files',
		'Downloaded: changed.md',
		'Downloaded: folder/new.md',
		'Deleting removed files',
		'Download complete: 2 downloaded, 0 deleted, 1 unchanged, 0 failed',
	]);
	assert.deepEqual(plugin.settings.knownRemotePaths, ['same.md', 'changed.md', 'folder/new.md']);
	assert.equal(plugin.settings.knownRemoteScope, 'test-bucket/bettersync');
	assert.equal(Buffer.from(plugin.app.vault.files.find((file) => file.path === 'changed.md').data).toString(), 'world');
	assert.equal(Buffer.from(plugin.app.vault.files.find((file) => file.path === 'folder/new.md').data).toString(), 'world');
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
						fileName: 'bettersync/new.md',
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
	plugin.settings.knownRemotePaths = ['old.md'];
	plugin.settings.knownRemoteScope = 'test-bucket/bettersync';
	plugin.settings.fileIds = { 'old.md': 'stable-id' };
	plugin.app.vault.files.push(new TFile('old.md', hello));

	await plugin.commands.find((entry) => entry.id === 'download-now').callback();

	assert.deepEqual([...plugin.app.vault.files].map((file) => file.path), ['new.md']);
	assert.equal(Buffer.from(plugin.app.vault.files[0].data).toString(), 'hello');
	assert.equal(requests.some((request) => request.url.startsWith('https://download.example')), false);
	assert.ok(plugin.logs.includes('Renamed: old.md -> new.md'));
	assert.deepEqual(notices, ['BetterSync: Download complete: 0 downloaded, 0 deleted, 1 unchanged, 0 failed']);
	assert.deepEqual(plugin.settings.knownRemotePaths, ['new.md']);
	assert.deepEqual(plugin.settings.fileIds, { 'new.md': 'stable-id' });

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
				json: { files: [{ fileName: 'bettersync/note.md', fileId: 'remote-file-id', contentSha1: remoteHash, size: 6, fileInfo: { 'bettersync-id': 'stable-id' } }] },
			};
		}
		if (options.url.startsWith('https://download.example/file/test-bucket/bettersync/note.md')) {
			return { status: 200, json: {}, arrayBuffer: remoteData };
		}
		throw new Error(`Unexpected request: ${options.url}`);
	});

	const plugin = await makePlugin();
	plugin.settings.bucket = 'test-bucket';
	plugin.settings.keyId = 'key-id';
	plugin.settings.applicationKey = 'application-key';
	plugin.settings.prefix = 'bettersync';
	plugin.settings.knownRemotePaths = ['note.md'];
	plugin.settings.knownRemoteScope = 'test-bucket/bettersync';
	plugin.settings.fileIds = { 'note.md': 'stable-id' };
	plugin.settings.syncedHashes = { 'stable-id': baseHash };
	plugin.app.vault.files.push(new TFile('note.md', localData));

	await plugin.commands.find((entry) => entry.id === 'download-now').callback();

	assert.equal(Buffer.from(plugin.app.vault.files.find((file) => file.path === 'note.md').data).toString(), 'remote');
	const conflict = plugin.app.vault.files.find((file) => file.path.includes('conflict from local'));
	assert.ok(conflict);
	assert.equal(Buffer.from(conflict.data).toString(), 'local');
	assert.ok(plugin.logs.some((line) => line.startsWith('Conflict copy: ')));
	assert.deepEqual(notices, ['BetterSync: Download complete: 1 downloaded, 0 deleted, 0 unchanged, 0 failed']);
	assert.deepEqual(plugin.settings.syncedHashes, { 'stable-id': remoteHash });
	assert.deepEqual(plugin.settings.knownRemotePaths, ['note.md']);

	setRequestHandler(null);
});

test('downloadNow deletes only previously known files that disappeared from B2', async () => {
	notices.length = 0;
	const helloHash = 'aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d';
	const hello = new TextEncoder().encode('hello').buffer;
	let remoteNames = ['same.md', 'gone.md'];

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
		new TFile('same.md', hello),
		new TFile('gone.md', hello),
		new TFile('unrelated.md', hello),
	);

	const command = plugin.commands.find((entry) => entry.id === 'download-now');
	await command.callback();

	assert.deepEqual([...plugin.app.vault.files].map((file) => file.path), ['same.md', 'gone.md', 'unrelated.md']);
	assert.deepEqual(plugin.settings.knownRemotePaths, ['same.md', 'gone.md']);
	assert.equal(plugin.settings.knownRemoteScope, 'test-bucket/bettersync');

	remoteNames = ['same.md'];
	notices.length = 0;
	await command.callback();

	assert.deepEqual(notices, ['BetterSync: Download complete: 0 downloaded, 1 deleted, 1 unchanged, 0 failed']);
	assert.ok(plugin.logs.includes('Deleted: gone.md'));
	assert.deepEqual([...plugin.app.vault.files].map((file) => file.path), ['same.md', 'unrelated.md']);
	assert.deepEqual(plugin.settings.knownRemotePaths, ['same.md']);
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
				json: { files: [{ fileName: 'bettersync/same.md', fileId: 'same-file-id', contentSha1: helloHash, size: 5 }] },
			};
		}
		throw new Error(`Unexpected request: ${options.url}`);
	});

	const plugin = await makePlugin();
	plugin.settings.bucket = 'test-bucket';
	plugin.settings.keyId = 'key-id';
	plugin.settings.applicationKey = 'application-key';
	plugin.settings.prefix = 'bettersync';
	plugin.settings.knownRemotePaths = ['old.md'];
	plugin.settings.knownRemoteScope = 'other-bucket/old-prefix';
	plugin.settings.fileIds = { 'old.md': 'stale-id' };
	plugin.settings.syncedHashes = { 'stale-id': helloHash };
	plugin.app.vault.files.push(new TFile('old.md', hello), new TFile('same.md', hello));

	const command = plugin.commands.find((entry) => entry.id === 'download-now');
	await command.callback();

	assert.deepEqual([...plugin.app.vault.files].map((file) => file.path), ['old.md', 'same.md']);
	assert.deepEqual(plugin.settings.knownRemotePaths, ['same.md']);
	assert.equal(plugin.settings.knownRemoteScope, 'test-bucket/bettersync');
	assert.equal(plugin.settings.fileIds['old.md'], undefined);
	assert.ok(plugin.settings.fileIds['same.md']);
	assert.equal(plugin.settings.syncedHashes['stale-id'], undefined);

	setRequestHandler(null);
});

test('settings persist across plugin instances', async () => {
	const plugin = await makePlugin();
	plugin.settings.bucket = 'test-bucket';
	plugin.settings.keyId = 'test-key';
	plugin.settings.applicationKey = 'secret';
	plugin.settings.prefix = 'vault-1';
	plugin.settings.knownRemotePaths = ['known.md'];
	plugin.settings.knownRemoteScope = 'test-bucket/vault-1';
	plugin.settings.fileIds = { 'known.md': 'stable-id' };
	plugin.settings.syncedHashes = { 'stable-id': 'abc123' };
	await plugin.saveSettings();

	const restored = new BetterSyncPlugin(makeApp(), makeManifest());
	await restored.onload();

	assert.equal(restored.settings.bucket, 'test-bucket');
	assert.equal(restored.settings.keyId, 'test-key');
	assert.equal(restored.settings.applicationKey, 'secret');
	assert.equal(restored.settings.prefix, 'vault-1');
	assert.deepEqual(restored.settings.knownRemotePaths, ['known.md']);
	assert.equal(restored.settings.knownRemoteScope, 'test-bucket/vault-1');
	assert.deepEqual(restored.settings.fileIds, { 'known.md': 'stable-id' });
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
