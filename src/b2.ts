export interface B2Credentials {
	bucket: string;
	keyId: string;
	applicationKey: string;
}

export interface B2Auth {
	accountId: string;
	authorizationToken: string;
	apiUrl: string;
	downloadUrl: string;
	bucketId?: string;
	bucketName?: string;
}

export interface B2Bucket {
	bucketId: string;
	bucketName: string;
}

export interface B2RequestOptions {
	url: string;
	method: 'GET' | 'POST';
	headers: Record<string, string>;
	body?: string | ArrayBuffer;
	contentType?: string;
	throw?: boolean;
}

export interface B2Response {
	status: number;
	json: any;
	arrayBuffer?: ArrayBuffer;
}

export type B2Request = (options: B2RequestOptions) => Promise<B2Response>;

const AUTHORIZE_URL = 'https://api.backblazeb2.com/b2api/v3/b2_authorize_account';

function assertOk(response: B2Response, action: string): void {
	if (response.status < 200 || response.status >= 300) {
		const detail = response.json?.message ? ` ${response.json.message}` : '';
		throw new Error(`${action} failed (HTTP ${response.status}).${detail}`);
	}
}

async function postJson<T>(
	url: string,
	token: string,
	body: unknown,
	request: B2Request,
	action = 'B2 request',
): Promise<T> {
	const response = await request({
		url,
		method: 'POST',
		headers: {
			Authorization: token,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify(body),
		throw: false,
	});
	assertOk(response, action);
	return response.json as T;
}

export async function authorizeAccount(credentials: B2Credentials, request: B2Request): Promise<B2Auth> {
	const missing: string[] = [];
	if (!credentials.bucket) missing.push('bucket');
	if (!credentials.keyId) missing.push('key ID');
	if (!credentials.applicationKey) missing.push('application key');
	if (missing.length > 0) {
		throw new Error(`Missing B2 setting: ${missing.join(', ')}.`);
	}

	const basic = btoa(`${credentials.keyId}:${credentials.applicationKey}`);
	const response = await request({
		url: AUTHORIZE_URL,
		method: 'GET',
		headers: { Authorization: `Basic ${basic}` },
		throw: false,
	});
	assertOk(response, 'B2 authorization');

	const data = response.json;
	const storage = data?.apiInfo?.storageApi ?? data;
	const apiUrl = storage?.apiUrl ?? data?.apiUrl;
	const downloadUrl = storage?.downloadUrl ?? data?.downloadUrl;
	if (!data?.accountId || !data?.authorizationToken || !apiUrl || !downloadUrl) {
		throw new Error('B2 authorization returned an incomplete response.');
	}

	return {
		accountId: data.accountId,
		authorizationToken: data.authorizationToken,
		apiUrl,
		downloadUrl,
		bucketId: storage?.bucketId,
		bucketName: storage?.bucketName,
	};
}

export async function findBucket(
	auth: B2Auth,
	bucketName: string,
	request: B2Request,
): Promise<B2Bucket | undefined> {
	if (auth.bucketName === bucketName && auth.bucketId) {
		return { bucketId: auth.bucketId, bucketName };
	}

	const data = await postJson<{ buckets?: B2Bucket[] }>(
		`${auth.apiUrl}/b2api/v3/b2_list_buckets`,
		auth.authorizationToken,
		{ accountId: auth.accountId, bucketName },
		request,
		'B2 list buckets',
	);
	return data.buckets?.find((bucket) => bucket.bucketName === bucketName);
}

export async function testB2Connection(credentials: B2Credentials, request: B2Request): Promise<B2Bucket> {
	const auth = await authorizeAccount(credentials, request);
	const bucket = await findBucket(auth, credentials.bucket, request);
	if (!bucket) {
		throw new Error(`Bucket "${credentials.bucket}" was not found or is not accessible.`);
	}
	return bucket;
}

export interface B2UploadAuth {
	uploadUrl: string;
	authorizationToken: string;
}

export interface B2RemoteFile {
	fileName: string;
	fileId: string;
	contentSha1: string;
	size: number;
	id?: string;
	blobHash?: string;
	fileInfo?: Record<string, string>;
}

export async function sha1Hex(data: ArrayBuffer): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-1', data);
	return Array.from(new Uint8Array(digest))
		.map((byte) => byte.toString(16).padStart(2, '0'))
		.join('');
}

export async function listRemoteFiles(
	auth: B2Auth,
	bucketId: string,
	prefix: string,
	request: B2Request,
): Promise<Map<string, B2RemoteFile>> {
	const remote = new Map<string, B2RemoteFile>();
	let startFileName: string | undefined;

	do {
		const body: Record<string, string> = { bucketId, prefix };
		if (startFileName) body.startFileName = startFileName;
		const data = await postJson<{ files?: B2RemoteFile[]; nextFileName?: string }>(
			`${auth.apiUrl}/b2api/v3/b2_list_file_names`,
			auth.authorizationToken,
			body,
			request,
			'B2 list file names',
		);
		for (const file of data.files ?? []) {
			if (!file.fileId || !file.contentSha1) continue;
			const id = typeof file.fileInfo?.['bettersync-id'] === 'string'
				? file.fileInfo['bettersync-id']
				: undefined;
			const blobHash = typeof file.fileInfo?.['bettersync-blob'] === 'string'
				? file.fileInfo['bettersync-blob']
				: undefined;
			remote.set(file.fileName, {
				...file,
				...(id ? { id } : {}),
				...(blobHash ? { blobHash } : {}),
			});
		}
		startFileName = data.nextFileName;
	} while (startFileName);

	return remote;
}

export async function deleteFile(
	auth: B2Auth,
	fileName: string,
	fileId: string,
	request: B2Request,
): Promise<void> {
	await postJson(
		`${auth.apiUrl}/b2api/v3/b2_delete_file_version`,
		auth.authorizationToken,
		{ fileName, fileId },
		request,
		'B2 delete file',
	);
}

export async function getUploadUrl(
	auth: B2Auth,
	bucketId: string,
	request: B2Request,
): Promise<B2UploadAuth> {
	const data = await postJson<B2UploadAuth>(
		`${auth.apiUrl}/b2api/v3/b2_get_upload_url`,
		auth.authorizationToken,
		{ bucketId },
		request,
		'B2 get upload URL',
	);
	return data;
}

export async function downloadFile(
	auth: B2Auth,
	bucketName: string,
	fileName: string,
	request: B2Request,
): Promise<ArrayBuffer> {
	const encodedName = fileName.split('/').map(encodeURIComponent).join('/');
	const response = await request({
		url: `${auth.downloadUrl.replace(/\/+$/, '')}/file/${encodeURIComponent(bucketName)}/${encodedName}`,
		method: 'GET',
		headers: { Authorization: auth.authorizationToken },
	});
	assertOk(response, 'B2 download');
	if (!response.arrayBuffer) {
		throw new Error('B2 download returned no data.');
	}
	return response.arrayBuffer;
}

export async function uploadFile(
	upload: B2UploadAuth,
	fileName: string,
	data: ArrayBuffer,
	sha1: string,
	request: B2Request,
	id?: string,
	blobHash?: string,
): Promise<string | undefined> {
	const response = await request({
		url: upload.uploadUrl,
		method: 'POST',
		headers: {
			Authorization: upload.authorizationToken,
			'Content-Type': 'b2/x-auto',
			'X-Bz-File-Name': encodeURIComponent(fileName),
			'X-Bz-Content-Sha1': sha1,
			...(id ? { 'X-Bz-Info-betterSync-Id': id } : {}),
			...(blobHash ? { 'X-Bz-Info-betterSync-Blob': blobHash } : {}),
		},
		contentType: 'b2/x-auto',
		body: data,
		throw: false,
	});
	assertOk(response, 'B2 upload');
	return typeof response.json?.fileId === 'string' ? response.json.fileId : undefined;
}
