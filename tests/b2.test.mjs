import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

await build({
	entryPoints: ['src/b2.ts'],
	outfile: 'tests/.build/b2.js',
	format: 'esm',
	platform: 'node',
	bundle: true,
	logLevel: 'silent',
});

const {
	authorizeAccount,
	deleteFile,
	downloadFile,
	findBucket,
	getUploadUrl,
	listRemoteFiles,
	sha1Hex,
	testB2Connection,
	uploadFile,
} = await import('./.build/b2.js');

const credentials = {
	bucket: 'notes',
	keyId: 'test-key-id',
	applicationKey: 'test-application-key',
};

const auth = {
	accountId: 'account-id',
	authorizationToken: 'auth-token',
	apiUrl: 'https://api.example',
	downloadUrl: 'https://download.example',
	bucketId: 'bucket-id',
	bucketName: 'notes',
};

const authResponse = {
	status: 200,
	json: {
		accountId: auth.accountId,
		authorizationToken: auth.authorizationToken,
		apiInfo: {
			storageApi: {
				apiUrl: auth.apiUrl,
				downloadUrl: auth.downloadUrl,
				bucketId: auth.bucketId,
				bucketName: auth.bucketName,
			},
		},
	},
};

const authWithoutBucket = { ...auth, bucketId: undefined, bucketName: undefined };
const authResponseWithoutBucket = {
	...authResponse,
	json: {
		accountId: auth.accountId,
		authorizationToken: auth.authorizationToken,
		apiInfo: { storageApi: { apiUrl: auth.apiUrl, downloadUrl: auth.downloadUrl } },
	},
};

const makeRequest = (responses) => {
	const calls = [];
	const request = async (options) => {
		calls.push(options);
		const response = responses.shift();
		if (!response) throw new Error('Unexpected request');
		return response;
	};
	return { calls, request };
};

test('authorizeAccount sends basic auth and reads the v3 storage API details', async () => {
	const { calls, request } = makeRequest([authResponse]);

	const result = await authorizeAccount(credentials, request);

	assert.deepEqual(result, auth);
	assert.equal(calls[0].url, 'https://api.backblazeb2.com/b2api/v3/b2_authorize_account');
	assert.equal(calls[0].method, 'GET');
	assert.equal(calls[0].headers.Authorization, `Basic ${btoa('test-key-id:test-application-key')}`);
});

test('authorizeAccount rejects missing settings', async () => {
	const { request } = makeRequest([]);

	await assert.rejects(
		authorizeAccount({ bucket: '', keyId: 'id', applicationKey: '' }, request),
		/Missing B2 setting: bucket, application key/,
	);
});

test('findBucket uses the bucket from a restricted key without listing buckets', async () => {
	const { calls, request } = makeRequest([]);

	const result = await findBucket(auth, 'notes', request);

	assert.deepEqual(result, { bucketId: 'bucket-id', bucketName: 'notes' });
	assert.equal(calls.length, 0);
});

test('findBucket lists buckets when the key does not name one', async () => {
	const bucket = { bucketId: 'bucket-id', bucketName: 'notes' };
	const { calls, request } = makeRequest([
		{ status: 200, json: { buckets: [{ bucketId: 'other-id', bucketName: 'other' }, bucket] } },
	]);

	const result = await findBucket(authWithoutBucket, 'notes', request);

	assert.deepEqual(result, bucket);
	assert.equal(calls[0].url, 'https://api.example/b2api/v3/b2_list_buckets');
	assert.equal(calls[0].method, 'POST');
	assert.equal(calls[0].headers.Authorization, 'auth-token');
	assert.deepEqual(JSON.parse(calls[0].body), { accountId: 'account-id', bucketName: 'notes' });
});

test('testB2Connection returns the bucket when it is accessible', async () => {
	const { request } = makeRequest([authResponse]);

	const result = await testB2Connection(credentials, request);

	assert.deepEqual(result, { bucketId: 'bucket-id', bucketName: 'notes' });
});

test('testB2Connection fails clearly when the bucket is missing', async () => {
	const { request } = makeRequest([authResponseWithoutBucket, { status: 200, json: { buckets: [] } }]);

	await assert.rejects(
		testB2Connection(credentials, request),
		/Bucket "notes" was not found or is not accessible\./,
	);
});

test('sha1Hex hashes bytes', async () => {
	const data = new TextEncoder().encode('hello').buffer;

	assert.equal(await sha1Hex(data), 'aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d');
});

test('listRemoteFiles follows pagination and reads stable IDs from file info', async () => {
	const first = {
		fileName: 'vault/a.md',
		fileId: 'id-a',
		contentSha1: 'aaa',
		size: 1,
		fileInfo: { 'bettersync-id': 'stable-a' },
	};
	const second = { fileName: 'vault/b.md', fileId: 'id-b', contentSha1: 'bbb', size: 2 };
	const { calls, request } = makeRequest([
		{
			status: 200,
			json: { files: [first], nextFileName: 'vault/b.md' },
		},
		{
			status: 200,
			json: { files: [second] },
		},
	]);

	const result = await listRemoteFiles(auth, 'bucket-id', 'vault/', request);

	assert.deepEqual(result, new Map([
		['vault/a.md', { ...first, id: 'stable-a' }],
		['vault/b.md', second],
	]));
	assert.deepEqual(JSON.parse(calls[0].body), { bucketId: 'bucket-id', prefix: 'vault/' });
	assert.deepEqual(JSON.parse(calls[1].body), {
		bucketId: 'bucket-id',
		prefix: 'vault/',
		startFileName: 'vault/b.md',
	});
});

test('listRemoteFiles reads blob hashes from file info', async () => {
	const file = {
		fileName: 'vault/image.png',
		fileId: 'id-image',
		contentSha1: 'pointer-hash',
		size: 20,
		fileInfo: { 'bettersync-id': 'stable-image', 'bettersync-blob': 'blob-hash' },
	};
	const { request } = makeRequest([{ status: 200, json: { files: [file] } }]);

	const result = await listRemoteFiles(auth, 'bucket-id', 'vault/', request);

	assert.deepEqual(result, new Map([
		['vault/image.png', { ...file, id: 'stable-image', blobHash: 'blob-hash' }],
	]));
});

test('getUploadUrl returns upload credentials', async () => {
	const upload = { uploadUrl: 'https://upload.example', authorizationToken: 'upload-token' };
	const { request } = makeRequest([{ status: 200, json: upload }]);

	assert.deepEqual(await getUploadUrl(auth, 'bucket-id', request), upload);
});

test('downloadFile fetches bytes from the download URL', async () => {
	const data = new TextEncoder().encode('hello').buffer;
	const { calls, request } = makeRequest([{ status: 200, json: {}, arrayBuffer: data }]);

	const result = await downloadFile(auth, 'notes', 'vault/note.md', request);

	assert.equal(result, data);
	assert.equal(calls[0].url, 'https://download.example/file/notes/vault/note.md');
	assert.equal(calls[0].headers.Authorization, 'auth-token');
});

test('deleteFile sends the file name and ID', async () => {
	const { calls, request } = makeRequest([{ status: 200, json: { fileId: 'file-id' } }]);

	await deleteFile(auth, 'vault/note.md', 'file-id', request);

	assert.equal(calls[0].url, 'https://api.example/b2api/v3/b2_delete_file_version');
	assert.equal(calls[0].method, 'POST');
	assert.equal(calls[0].headers.Authorization, 'auth-token');
	assert.deepEqual(JSON.parse(calls[0].body), { fileName: 'vault/note.md', fileId: 'file-id' });
});

test('uploadFile sends encoded file name, checksum, bytes and stable ID', async () => {
	const upload = { uploadUrl: 'https://upload.example', authorizationToken: 'upload-token' };
	const data = new TextEncoder().encode('hello').buffer;
	const { calls, request } = makeRequest([{ status: 200, json: { fileId: 'file-id' } }]);

	await uploadFile(upload, 'vault/নোট.md', data, 'checksum', request, 'stable-id');

	assert.equal(calls[0].url, 'https://upload.example');
	assert.equal(calls[0].headers['X-Bz-File-Name'], encodeURIComponent('vault/নোট.md'));
	assert.equal(calls[0].headers['X-Bz-Content-Sha1'], 'checksum');
	assert.equal(calls[0].headers['X-Bz-Info-betterSync-Id'], 'stable-id');
	assert.equal(calls[0].headers.Authorization, 'upload-token');
	assert.equal(calls[0].body, data);
	assert.equal(calls[0].headers['Content-Type'], 'b2/x-auto');
});

test('uploadFile sends blob metadata when provided', async () => {
	const upload = { uploadUrl: 'https://upload.example', authorizationToken: 'upload-token' };
	const data = new TextEncoder().encode('bytes').buffer;
	const { calls, request } = makeRequest([{ status: 200, json: { fileId: 'file-id' } }]);

	await uploadFile(upload, 'vault/image.png', data, 'checksum', request, 'stable-id', 'blob-hash');

	assert.equal(calls[0].headers['X-Bz-Info-betterSync-Id'], 'stable-id');
	assert.equal(calls[0].headers['X-Bz-Info-betterSync-Blob'], 'blob-hash');
});

test('uploadFile omits stable ID metadata when none is provided', async () => {
	const upload = { uploadUrl: 'https://upload.example', authorizationToken: 'upload-token' };
	const data = new TextEncoder().encode('hello').buffer;
	const { calls, request } = makeRequest([{ status: 200, json: { fileId: 'file-id' } }]);

	await uploadFile(upload, 'vault/note.md', data, 'checksum', request);

	assert.equal(calls[0].headers['X-Bz-Info-betterSync-Id'], undefined);
});
