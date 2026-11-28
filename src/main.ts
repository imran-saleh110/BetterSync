import {
	App,
	ItemView,
	Notice,
	Platform,
	Plugin,
	PluginSettingTab,
	requestUrl,
	Setting,
	TFile,
	WorkspaceLeaf,
} from 'obsidian';
import https from 'https';
import {
	authorizeAccount,
	B2Auth,
	B2Bucket,
	B2Credentials,
	B2RemoteFile,
	B2Request,
	B2UploadAuth,
	deleteFile,
	downloadFile,
	findBucket,
	getUploadUrl,
	listRemoteFiles,
	sha1Hex,
	testB2Connection,
	uploadFile,
} from './b2';
import {
	applyLocalText,
	createDoc,
	CrdtDoc,
	deserializeDoc,
	mergeDocs,
	renderText,
	serializeDoc,
} from './crdt';
import {
	appendOp,
	compactOpsLog,
	createOpsLog,
	deserializeOps,
	latestOps,
	Op,
	OpsLog,
	serializeOps,
	superseded,
} from './ops';

export const VIEW_TYPE_BETTERSYNC = 'bettersync-view';

interface BetterSyncSettings extends B2Credentials {
	prefix: string;
	knownRemotePaths: string[];
	knownRemoteScope: string;
	fileIds: Record<string, string>;
	syncedHashes: Record<string, string>;
	crdtSite: string;
	crdtDocs: Record<string, string>;
	crdtDocHashes: Record<string, string>;
	opsSite: string;
	syncConfig: boolean;
	headToken: string;
	syncedAt: number;
	lastCompactedAt: number;
}

const DEFAULT_SETTINGS: BetterSyncSettings = {
	bucket: '',
	keyId: '',
	applicationKey: '',
	prefix: 'bettersync',
	knownRemotePaths: [],
	knownRemoteScope: '',
	fileIds: {},
	syncedHashes: {},
	crdtSite: '',
	crdtDocs: {},
	crdtDocHashes: {},
	opsSite: '',
	syncConfig: true,
	headToken: '',
	syncedAt: 0,
	lastCompactedAt: Date.now(),
};

const CRDT_DIR = '.bettersync-crdt/';
const OPS_DIR = '.bettersync-ops/';
const BLOBS_DIR = '.bettersync-blobs/';
const HEAD_DIR = '.bettersync-head/';
const CONFIG_DIR = '.obsidian/';
const COMPACT_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CONFIG_EXCLUDES = [
	'.obsidian/workspace.json',
	'.obsidian/workspace-mobile.json',
	'.obsidian/cache/',
	'.obsidian/plugins/bettersync/',
];

interface SyncFile {
	path: string;
	config?: boolean;
}

interface HeadFile {
	f: string; // B2 file ID, needed to delete without listing the bucket
	h: string; // content SHA-1
	i?: string; // stable file ID
	b?: string; // blob hash for binary pointers
}

interface HeadSource {
	name: string;
	token: string;
	files?: Map<string, B2RemoteFile>;
}

interface RemoteHead {
	token: string;
	changed: boolean;
	files?: Map<string, B2RemoteFile>;
	sources: HeadSource[];
	legacyOnly: boolean;
}

const remoteManifestSignature = (files: Map<string, B2RemoteFile>): string =>
	[...files.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, file]) => `${name}\u0000${file.fileId}\u0000${file.contentSha1}`)
		.join('\u0001');

const isConfigPath = (path: string): boolean => path.startsWith(CONFIG_DIR);
const isSyncablePath = (path: string, syncConfig: boolean): boolean => {
	if (!isConfigPath(path)) return true;
	if (!syncConfig) return false;
	return !CONFIG_EXCLUDES.some((excluded) => path === excluded || path.startsWith(excluded));
};

const isTextNote = (path: string): boolean => path.toLowerCase().endsWith('.md');

const BINARY_EXTENSIONS = new Set([
	'.png', '.jpg', '.jpeg', '.gif', '.webp', '.heic', '.heif', '.bmp', '.tif', '.tiff', '.ico',
	'.pdf', '.zip', '.gz', '.tar', '.7z', '.rar', '.bin', '.exe', '.dll',
	'.mp3', '.mp4', '.mov', '.wav', '.flac', '.ogg', '.webm', '.mkv',
	'.woff', '.woff2', '.ttf', '.otf', '.eot',
	'.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp',
	'.psd', '.ai', '.sketch', '.db', '.sqlite',
]);
const isBinaryFile = (path: string): boolean => {
	const dot = path.lastIndexOf('.');
	return dot >= 0 && BINARY_EXTENSIONS.has(path.slice(dot).toLowerCase());
};

const crdtSidecarName = (remotePrefix: string, id: string): string =>
	`${remotePrefix}${CRDT_DIR}${encodeURIComponent(id)}.json`;

const opsLogName = (remotePrefix: string, site: string): string =>
	`${remotePrefix}${OPS_DIR}${encodeURIComponent(site)}.json`;

const blobName = (remotePrefix: string, hash: string): string =>
	`${remotePrefix}${BLOBS_DIR}${hash}`;

const headName = (remotePrefix: string): string => `${remotePrefix}${HEAD_DIR}head.json`;
const deviceHeadName = (remotePrefix: string, site: string): string =>
	`${remotePrefix}${HEAD_DIR}${encodeURIComponent(site)}.json`;

const combinedHeadToken = (sources: HeadSource[]): string => {
	if (sources.length === 1) return sources[0].token;
	const parts = sources
		.map((source) => [source.name, source.token] as const)
		.sort(([a], [b]) => a.localeCompare(b));
	return `multi:${JSON.stringify(parts)}`;
};

const parseHeadData = (data: ArrayBuffer): { token: string; files?: Map<string, B2RemoteFile> } => {
	let token = 'missing';
	let files: Map<string, B2RemoteFile> | undefined;
	try {
		const parsed = JSON.parse(new TextDecoder().decode(data));
		if (typeof parsed?.v === 'string') token = parsed.v;
		if (parsed?.files && typeof parsed.files === 'object') {
			const manifest = new Map<string, B2RemoteFile>();
			for (const [name, entry] of Object.entries(parsed.files)) {
				const file = entry as HeadFile;
				if (!file || typeof file.f !== 'string' || typeof file.h !== 'string') {
					manifest.clear();
					break;
				}
				manifest.set(name, {
					fileName: name,
					fileId: file.f,
					contentSha1: file.h,
					size: 0,
					...(file.i ? { id: file.i } : {}),
					...(file.b ? { blobHash: file.b } : {}),
				});
			}
			if (manifest.size) files = manifest;
		}
	} catch {
		// An unreadable head counts as a change.
	}
	return { token, files };
};

const contentHash = (file?: B2RemoteFile): string | undefined =>
	file?.blobHash ?? file?.contentSha1;

// Web Crypto's randomUUID is not available in every mobile WebView.
const randomId = (): string => {
	const webCrypto = globalThis.crypto as Crypto & { randomUUID?: () => string };
	if (typeof webCrypto?.randomUUID === 'function') return webCrypto.randomUUID();
	const bytes = new Uint8Array(16);
	if (typeof webCrypto?.getRandomValues === 'function') webCrypto.getRandomValues(bytes);
	else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

type TextFieldKey = 'bucket' | 'keyId' | 'applicationKey' | 'prefix';

// Desktop: Node's https works and avoids Obsidian's Electron transport (which B2 rejects here).
// Uses only web-standard byte APIs so nothing depends on the Node Buffer global.
const nodeRequest: B2Request = (options) => new Promise((resolve, reject) => {
	const body = options.body === undefined
		? undefined
		: typeof options.body === 'string'
			? new TextEncoder().encode(options.body)
			: new Uint8Array(options.body);
	const request = https.request(options.url, {
		method: options.method,
		headers: {
			...options.headers,
			...(body ? { 'Content-Length': String(body.length) } : {}),
		},
	}, (response) => {
		const chunks: Uint8Array[] = [];
		response.on('data', (chunk: Uint8Array) => chunks.push(chunk));
		response.on('end', () => {
			const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
			const bytes = new Uint8Array(total);
			let offset = 0;
			for (const chunk of chunks) {
				bytes.set(chunk, offset);
				offset += chunk.length;
			}
			let json: unknown = {};
			try {
				json = JSON.parse(new TextDecoder().decode(bytes));
			} catch {
				// Keep an empty object for a non-JSON response.
			}
			resolve({ status: response.statusCode ?? 0, json, arrayBuffer: bytes.buffer });
		});
	});
	request.on('error', reject);
	if (body) request.write(body);
	request.end();
});

// Mobile: Node APIs are unavailable, so use Obsidian's cross-platform requestUrl.
const webRequest: B2Request = async (options) => {
	const response = await requestUrl({
		url: options.url,
		method: options.method,
		headers: options.headers,
		body: options.body,
		throw: false,
	});
	let json: unknown = {};
	try {
		json = response.json ?? (response.text ? JSON.parse(response.text) : {});
	} catch {
		// Keep an empty object for a non-JSON response.
	}
	return { status: response.status, json, arrayBuffer: response.arrayBuffer };
};

const b2Request: B2Request = (options) =>
	!Platform.isMobileApp && typeof https?.request === 'function'
		? nodeRequest(options)
		: webRequest(options);

type LogLevel = 'success' | 'failed' | 'info';

interface LogLine {
	level: LogLevel;
	text: string;
}

const logPath = (message: string, prefix: string): string => message.slice(prefix.length).trim();

const formatLogLine = (message: string): LogLine => {
	const success = (text: string): LogLine => ({ level: 'success', text });
	const failed = (text: string): LogLine => ({ level: 'failed', text });
	const info = (): LogLine => ({ level: 'info', text: message });

	if (message.startsWith('Uploaded: ')) return success(`${logPath(message, 'Uploaded: ')} uploaded`);
	if (message.startsWith('Downloaded: ')) return success(`${logPath(message, 'Downloaded: ')} downloaded`);
	if (message.startsWith('Merged: ')) return success(`${logPath(message, 'Merged: ')} merged`);
	if (message.startsWith('Renamed: ')) {
		const [from, to] = logPath(message, 'Renamed: ').split(' -> ');
		return to ? success(`${from} renamed to ${to}`) : success(message);
	}
	if (message.startsWith('Deleted from B2: ')) return success(`${logPath(message, 'Deleted from B2: ')} was deleted`);
	if (message.startsWith('Deleted: ')) {
		const rest = logPath(message, 'Deleted: ');
		const path = rest.split(' (')[0];
		return success(`${path} was deleted${rest.includes('conflict copy:') ? '. there is a conflict copy.' : ''}`);
	}
	if (message.startsWith('Conflict copy: ')) return success(`conflict copy created: ${logPath(message, 'Conflict copy: ')}`);
	if (message.startsWith('Sync complete:') || message.startsWith('Upload complete:')
		|| message.startsWith('Download complete:') || message === 'Compaction complete'
		|| message.startsWith('B2 connection OK')) return success(message);

	const failure = (message: string, prefix: string, action: string): LogLine => {
		const rest = logPath(message, prefix);
		const detailAt = rest.lastIndexOf(' (');
		const path = detailAt >= 0 ? rest.slice(0, detailAt) : rest;
		const detail = detailAt >= 0 ? rest.slice(detailAt) : '';
		return failed(`${path} failed to ${action}${detail}`);
	};

	if (message.startsWith('Failed to upload: ')) return failure(message, 'Failed to upload: ', 'upload');
	if (message.startsWith('Failed to download: ')) return failure(message, 'Failed to download: ', 'download');
	if (message.startsWith('Failed to delete from B2: ')) {
		return failed(`${logPath(message, 'Failed to delete from B2: ')} failed to delete from B2`);
	}
	if (message.startsWith('Failed to delete: ')) {
		return failed(`${logPath(message, 'Failed to delete: ')} failed to delete locally`);
	}
	if (message.startsWith('Failed to apply delete: ')) {
		return failed(`${logPath(message, 'Failed to apply delete: ')} failed to delete`);
	}
	if (message.startsWith('Failed to rename: ')) {
		return failed(`${logPath(message, 'Failed to rename: ')} failed to rename`);
	}
	if (message.startsWith('Failed to write ')) return failed(message);
	if (message.includes(' failed')) return failed(message);

	return info();
};

class BetterSyncView extends ItemView {
	private logEl?: HTMLElement;

	constructor(leaf: WorkspaceLeaf, private plugin: BetterSyncPlugin) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE_BETTERSYNC;
	}

	getDisplayText(): string {
		return 'BetterSync';
	}

	getIcon(): string {
		return 'refresh-cw';
	}

	async onOpen(): Promise<void> {
		this.contentEl.empty();
		const header = this.contentEl.createEl('div', { cls: 'bettersync-header' });
		header.setAttribute('style', 'display: flex; align-items: center; justify-content: space-between;');
		header.createEl('h2', { text: 'BetterSync' });
		const clear = header.createEl('button', { text: 'Clear logs' });
		clear.addEventListener('click', () => this.plugin.clearLogs());
		this.logEl = this.contentEl.createEl('div', { cls: 'bettersync-logs' });
		for (const message of this.plugin.logs) this.addLogLine(message);
	}

	addLog(message: string): void {
		this.addLogLine(message);
	}

	clearLogs(): void {
		this.logEl?.empty();
	}

	private addLogLine(message: string): void {
		if (!this.logEl) return;
		const line = formatLogLine(message);
		const item = this.logEl.createEl('div');
		item.setAttribute('style', 'margin-bottom: 0.5em;');
		if (line.level !== 'info') {
			const color = line.level === 'success' ? '#4caf50' : '#f44336';
			item.createEl('span', {
				text: line.level === 'success' ? '[SUCCESS] ' : '[FAILED] ',
			}).setAttribute('style', `color: ${color}`);
		}
		item.createEl('span', { text: line.text });
	}
}

class BetterSyncSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: BetterSyncPlugin) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		const addField = (
			name: string,
			desc: string,
			key: TextFieldKey,
			password = false,
		) => {
			new Setting(containerEl)
				.setName(name)
				.setDesc(desc)
				.addText((text) => {
					if (password) text.inputEl.type = 'password';
					text.setValue(this.plugin.settings[key])
						.onChange(async (value) => {
							this.plugin.settings[key] = value;
							await this.plugin.saveSettings();
						});
				});
		};

		addField('Bucket', 'Backblaze B2 bucket name.', 'bucket');
		addField('Key ID', 'B2 application key ID.', 'keyId');
		addField('Application key', 'B2 application key.', 'applicationKey', true);
		addField('Remote prefix', 'Folder inside the bucket.', 'prefix');

		new Setting(containerEl)
			.setName('Sync Obsidian settings')
			.setDesc('Sync .obsidian/ files except workspace layouts, caches, and this plugin\'s folder.')
			.addToggle((toggle) => {
				toggle.setValue(this.plugin.settings.syncConfig)
					.onChange(async (value) => {
						this.plugin.settings.syncConfig = value;
						await this.plugin.saveSettings();
					});
			});
	}
}

export default class BetterSyncPlugin extends Plugin {
	settings: BetterSyncSettings = { ...DEFAULT_SETTINGS };
	syncing = false;
	logs: string[] = [];
	private ribbonIcon?: HTMLElement;
	private view?: BetterSyncView;

	async onload(): Promise<void> {
		await this.loadSettings();

		this.ribbonIcon = this.addRibbonIcon('refresh-cw', 'BetterSync: idle', () => this.syncNow());
		this.setRibbonState(false);

		this.addCommand({
			id: 'sync-now',
			name: 'Sync now',
			callback: () => this.syncNow(),
		});
		this.addCommand({
			id: 'show-sync-panel',
			name: 'Show sync panel',
			callback: () => { void this.activateView(); },
		});
		this.addCommand({
			id: 'test-b2-connection',
			name: 'Test B2 connection',
			callback: () => this.checkB2Connection(),
		});
		this.addCommand({
			id: 'compact-now',
			name: 'Compact logs now',
			callback: () => this.compactNow(),
		});

		this.registerView(VIEW_TYPE_BETTERSYNC, (leaf) => {
			this.view = new BetterSyncView(leaf, this);
			return this.view;
		});
		this.addSettingTab(new BetterSyncSettingTab(this.app, this));

		this.app.workspace.onLayoutReady(() => { void this.activateView(); });
	}

	setSyncing(syncing: boolean): void {
		if (this.syncing === syncing) return;
		this.syncing = syncing;
		this.setRibbonState(syncing);
	}

	private async collectLocalFiles(): Promise<Map<string, SyncFile>> {
		const files: SyncFile[] = this.app.vault.getFiles()
			.filter((file) => !isConfigPath(file.path));

		if (this.settings.syncConfig) {
			const walk = async (folder: string): Promise<void> => {
				let listing;
				try {
					listing = await this.app.vault.adapter.list(folder);
				} catch {
					return;
				}
				const join = (name: string): string => name.startsWith(`${folder}/`)
					? name
					: `${folder}/${name}`.replace(/^\/+/, '');
				for (const name of listing.files) {
					const path = join(name);
					if (isSyncablePath(path, true)) files.push({ path, config: true });
				}
				for (const name of listing.folders) {
					const path = join(name);
					if (isSyncablePath(path, true)) await walk(path);
				}
			};
			await walk(CONFIG_DIR.replace(/\/$/, ''));
		}

		return new Map(files.map((file) => [file.path, file]));
	}

	private async readLocalFile(file: SyncFile): Promise<ArrayBuffer> {
		return file.config
			? this.app.vault.adapter.readBinary(file.path)
			: this.app.vault.readBinary(file as TFile);
	}

	private async writeLocalFile(path: string, data: ArrayBuffer, file?: SyncFile): Promise<void> {
		if (isConfigPath(path)) {
			await this.ensureConfigFolder(path);
			await this.app.vault.adapter.writeBinary(path, data);
		} else if (file && !file.config) {
			await this.app.vault.modifyBinary(file as TFile, data);
		} else {
			await this.ensureParentFolder(path);
			await this.app.vault.createBinary(path, data);
		}
	}

	private async renameLocalFile(file: SyncFile, path: string): Promise<void> {
		if (file.config) {
			await this.ensureConfigFolder(path);
			await this.app.vault.adapter.rename(file.path, path);
		} else {
			await this.app.vault.rename(file as TFile, path);
		}
		file.path = path;
	}

	private async deleteLocalFile(file: SyncFile): Promise<void> {
		if (file.config) {
			await this.app.vault.adapter.remove(file.path);
		} else {
			await this.app.vault.delete(file as TFile);
		}
	}

	private async ensureConfigFolder(path: string): Promise<void> {
		const folder = path.split('/').slice(0, -1).join('/');
		if (folder && !await this.app.vault.adapter.exists(folder)) {
			await this.app.vault.adapter.mkdir(folder);
		}
	}

	private async readRemoteHead(
		auth: B2Auth,
		bucket: B2Bucket,
		remotePrefix: string,
	): Promise<RemoteHead> {
		const headFiles = await listRemoteFiles(
			auth, bucket.bucketId, `${remotePrefix}${HEAD_DIR}`, b2Request,
		);
		const sources: HeadSource[] = [];
		for (const name of headFiles.keys()) {
			if (!name.startsWith(`${remotePrefix}${HEAD_DIR}`) || !name.endsWith('.json')) continue;
			let parsed: { token: string; files?: Map<string, B2RemoteFile> } = { token: 'missing' };
			try {
				const data = await downloadFile(auth, bucket.bucketName, name, b2Request);
				parsed = parseHeadData(data);
			} catch {
				// An unreadable head counts as a change.
			}
			sources.push({ name, token: parsed.token, files: parsed.files });
		}
		const legacy = headName(remotePrefix);
		const deviceSources = sources.filter((source) => source.name !== legacy);
		const active = deviceSources.length
			? deviceSources
			: sources.filter((source) => source.name === legacy);
		const effective = combinedHeadToken(active);
		const signatures = active.map((source) => remoteManifestSignature(source.files ?? new Map()));
		const files = active.length && signatures.every((signature) => signature === signatures[0])
			? active[0].files
			: undefined;
		const legacyOnly = active.length === 1 && active[0].name === legacy;
		return {
			token: effective,
			changed: effective !== this.settings.headToken || !files || legacyOnly,
			files,
			sources: active,
			legacyOnly,
		};
	}

	private recordUploaded(
		files: Map<string, B2RemoteFile>,
		name: string,
		data: ArrayBuffer,
		hash: string,
		fileId?: string,
		id?: string,
		blobHash?: string,
	): void {
		files.set(name, {
			fileName: name,
			fileId: fileId ?? files.get(name)?.fileId ?? '',
			contentSha1: hash,
			size: data.byteLength,
			...(id ? { id } : {}),
			...(blobHash ? { blobHash } : {}),
		});
	}

	private async writeRemoteHead(
		upload: B2UploadAuth,
		remotePrefix: string,
		site: string,
		token: string,
		files: Map<string, B2RemoteFile>,
		sources: HeadSource[],
	): Promise<{ token: string; sources: HeadSource[] }> {
		const manifest: Record<string, HeadFile> = {};
		const ownName = deviceHeadName(remotePrefix, site);
		for (const [name, file] of files) {
			if (name.startsWith(`${remotePrefix}${HEAD_DIR}`) || !file.fileId) continue;
			manifest[name] = {
				f: file.fileId,
				h: file.contentSha1,
				...(file.id ? { i: file.id } : {}),
				...(file.blobHash ? { b: file.blobHash } : {}),
			};
		}
		const data = new TextEncoder().encode(JSON.stringify({ v: token, files: manifest })).buffer as ArrayBuffer;
		const hash = await sha1Hex(data);
		await uploadFile(upload, ownName, data, hash, b2Request);
		const nextSources: HeadSource[] = [
			...sources.filter((source) => source.name !== ownName && source.name !== headName(remotePrefix)),
			{ name: ownName, token, files },
		];
		return { token: combinedHeadToken(nextSources), sources: nextSources };
	}

	private resetForScope(scope: string): void {
		if (this.settings.knownRemoteScope === scope) return;
		this.settings.knownRemotePaths = [];
		this.settings.fileIds = {};
		this.settings.syncedHashes = {};
		this.settings.crdtDocs = {};
		this.settings.crdtDocHashes = {};
		this.settings.headToken = '';
		this.settings.syncedAt = 0;
		this.settings.knownRemoteScope = scope;
	}

	private async compactNow(): Promise<void> {
		if (this.syncing) return;
		this.setSyncing(true);
		try {
			const auth = await authorizeAccount(this.settings, b2Request);
			const bucket = await findBucket(auth, this.settings.bucket, b2Request);
			if (!bucket) {
				throw new Error(`Bucket "${this.settings.bucket}" was not found or is not accessible.`);
			}
			const prefix = this.settings.prefix.replace(/^\/+|\/+$/g, '');
			const remotePrefix = prefix ? `${prefix}/` : '';
			this.resetForScope(`${this.settings.bucket}/${prefix}`);
			const head = await this.readRemoteHead(auth, bucket, remotePrefix);
			await this.compactAgainstBucket(auth, bucket, remotePrefix, head);
			this.log('Compaction complete');
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			this.log(`Compaction failed: ${detail}`);
		} finally {
			this.setSyncing(false);
		}
	}

	private async compactIfDue(
		auth: B2Auth,
		bucket: B2Bucket,
		remotePrefix: string,
		head: RemoteHead,
	): Promise<RemoteHead> {
		if (Date.now() - this.settings.lastCompactedAt < COMPACT_INTERVAL_MS) return head;
		return this.compactAgainstBucket(auth, bucket, remotePrefix, head);
	}

	private async compactAgainstBucket(
		auth: B2Auth,
		bucket: B2Bucket,
		remotePrefix: string,
		head: RemoteHead,
	): Promise<RemoteHead> {
		this.log('Compacting logs');
		const remoteFiles = await listRemoteFiles(auth, bucket.bucketId, remotePrefix, b2Request);
		this.log(`Reconciled file list: ${remoteFiles.size} files`);
		const upload = await getUploadUrl(auth, bucket.bucketId, b2Request);
		const logs = await this.readOpsLogs(auth, bucket, remoteFiles, remotePrefix);
		const ownLog = this.ownOpsLog(logs);
		const compacted = compactOpsLog(ownLog);
		if (compacted.o.length !== ownLog.o.length) {
			await this.writeOpsLog(upload, remotePrefix, compacted, remoteFiles);
			this.log(`Compacted operation log: ${ownLog.o.length - compacted.o.length} operations removed`);
		}
		const next = await this.writeRemoteHead(
			upload, remotePrefix, this.settings.opsSite, randomId(), remoteFiles, head.sources,
		);
		this.settings.headToken = next.token;
		this.settings.lastCompactedAt = Date.now();
		await this.saveSettings();
		return { ...head, token: next.token, changed: false, files: remoteFiles, sources: next.sources, legacyOnly: false };
	}

	private async isNewSinceLastSync(file: SyncFile): Promise<boolean> {
		if (!this.settings.syncedAt) return false;
		const stat = file.config
			? await this.app.vault.adapter.stat(file.path)
			: (file as TFile).stat;
		return Boolean(stat && stat.mtime > this.settings.syncedAt);
	}

	private async hasLocalChanges(): Promise<boolean> {
		if (!this.settings.syncedAt) return true;
		const files = await this.collectLocalFiles();
		const known = new Set(this.settings.knownRemotePaths
			.filter((path) => isSyncablePath(path, this.settings.syncConfig)));
		if (files.size !== known.size) return true;
		for (const path of known) {
			if (!files.has(path)) return true;
		}
		for (const [path, file] of files) {
			if (!known.has(path)) return true;
			const stat = file.config
				? await this.app.vault.adapter.stat(path)
				: (file as TFile).stat;
			if (!stat || stat.mtime > this.settings.syncedAt) return true;
		}
		return false;
	}

	async syncNow(): Promise<void> {
		if (this.syncing) return;
		this.setSyncing(true);
		try {
			// Upload first so local edits are never overwritten by incoming remote data.
			const up = await this.uploadVaultToB2();
			if (up.failed > 0) throw new Error(`${up.failed} file(s) could not be uploaded; download skipped to protect local changes.`);
			// Force the download pass: the upload pass records the new head token, so it would
			// otherwise think there is nothing to do and leave remote-only files behind.
			const down = up.headSkipped
				? { downloaded: 0, deleted: 0, skipped: 0, failed: 0 }
				: await this.downloadFromB2(true);
			const message = `Sync complete: ${up.uploaded + down.downloaded} transferred, ${up.deleted + down.deleted} deleted, ${up.skipped + down.skipped} unchanged, ${up.failed + down.failed} failed`;
			this.log(message);
			new Notice(`BetterSync: ${message}`);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			const message = `Sync failed: ${detail}`;
			this.log(message);
			new Notice(`BetterSync: ${message}`);
		} finally {
			this.setSyncing(false);
		}
	}

	// Kept for callers/tests that want the upload half only.
	async uploadNow(): Promise<void> {
		if (this.syncing) return;
		this.setSyncing(true);
		try {
			const result = await this.uploadVaultToB2();
			if (result.headSkipped) return;
			const message = `Upload complete: ${result.uploaded} uploaded, ${result.deleted} deleted, ${result.skipped} unchanged, ${result.failed} failed`;
			this.log(message);
			new Notice(`BetterSync: ${message}`);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			const message = `Upload failed: ${detail}`;
			this.log(message);
			new Notice(`BetterSync: ${message}`);
		} finally {
			this.setSyncing(false);
		}
	}

	private async uploadVaultToB2(): Promise<{ uploaded: number; deleted: number; skipped: number; failed: number; headSkipped?: boolean }> {
		const auth = await authorizeAccount(this.settings, b2Request);
		const bucket = await findBucket(auth, this.settings.bucket, b2Request);
		if (!bucket) {
			throw new Error(`Bucket "${this.settings.bucket}" was not found or is not accessible.`);
		}

		const prefix = this.settings.prefix.replace(/^\/+|\/+$/g, '');
		const remotePrefix = prefix ? `${prefix}/` : '';
		this.resetForScope(`${this.settings.bucket}/${prefix}`);
		let head = await this.readRemoteHead(auth, bucket, remotePrefix);
		head = await this.compactIfDue(auth, bucket, remotePrefix, head);
		const localChanges = !head.changed && await this.hasLocalChanges();
		if (!head.changed && !localChanges) {
			this.log('Remote head unchanged; sync skipped');
			return { uploaded: 0, deleted: 0, skipped: 0, failed: 0, headSkipped: true };
		}
		if (localChanges) this.log('Local changes detected; syncing');

		const previouslyKnown = new Set(this.settings.knownRemotePaths);
		const forceList = this.settings.syncedAt === 0;

		this.log('Reading remote file list');
		const remoteFiles = head.files && !forceList
			? head.files
			: await listRemoteFiles(auth, bucket.bucketId, remotePrefix, b2Request);
		const initialManifest = remoteManifestSignature(remoteFiles);
		this.log(`Remote file list: ${remoteFiles.size} files`);
		this.log('Preparing upload');
		const upload = await getUploadUrl(auth, bucket.bucketId, b2Request);
		this.log('Uploading files');

		const localFiles = await this.collectLocalFiles();
		const fileIds = { ...this.settings.fileIds };
		const syncedHashes = { ...this.settings.syncedHashes };
		const crdtDocs = { ...this.settings.crdtDocs };
		const crdtDocHashes = { ...this.settings.crdtDocHashes };
		const currentPaths = new Set<string>();
		const uploadedBlobPaths: { name: string; hash: string }[] = [];
		const uploadedBlobs = new Set<string>();
		let uploaded = 0;
		let skipped = 0;
		let deleted = 0;
		let failed = 0;

		const opsLogs = await this.readOpsLogs(auth, bucket, remoteFiles, remotePrefix);
		const ownLog = this.ownOpsLog(opsLogs);
		if (!opsLogs.includes(ownLog)) opsLogs.push(ownLog);
		const opsStart = ownLog.q;
		const deletes = this.remoteDeletes(opsLogs);
		// A tombstone is authoritative: remove stale manifest entries before deciding
		// what to upload, otherwise this device re-PUTs the file and resurrects it.
		this.pruneDeletedRemoteFiles(remoteFiles, deletes, remotePrefix);
		const appliedDeletes = await this.applyRemoteDeletes(
			remoteFiles, localFiles, fileIds, syncedHashes, crdtDocs, crdtDocHashes,
			currentPaths, deletes,
		);
		deleted += appliedDeletes.deleted;
		failed += appliedDeletes.failed;

		for (const file of localFiles.values()) {
			const remoteName = `${remotePrefix}${file.path}`;
			let newBlobHash: string | undefined;
			try {
				const data = await this.readLocalFile(file);
				const hash = await sha1Hex(data);
				const remoteFile = remoteFiles.get(remoteName);
				const remoteHash = contentHash(remoteFile);
				let id = fileIds[file.path];

				if (!id && remoteHash === hash && remoteFile?.id) {
					id = remoteFile.id;
					fileIds[file.path] = id;
				}

				if (!id) {
					// A renamed file keeps its old mtime; a fresh copy gets a new one.
					const newlyCreated = await this.isNewSinceLastSync(file);
					const renamed = newlyCreated ? undefined : Object.entries(fileIds).find(([oldPath, oldId]) => {
						if (localFiles.has(oldPath) || currentPaths.has(oldPath)) return false;
						const oldRemote = remoteFiles.get(`${remotePrefix}${oldPath}`);
						return contentHash(oldRemote) === hash && (!oldRemote?.id || oldRemote.id === oldId);
					});
					if (renamed) {
						const [oldPath, oldId] = renamed;
						delete fileIds[oldPath];
						fileIds[file.path] = oldId;
						id = oldId;
						appendOp(ownLog, 'move', id, { path: file.path, from: oldPath, hash });
						this.log(`Renamed: ${oldPath} -> ${file.path}`);
					} else {
						id = randomId();
						fileIds[file.path] = id;
					}
				}

				const textNote = !file.config && isTextNote(file.path);
				const binary = !file.config && isBinaryFile(file.path);
				const sidecarName = crdtSidecarName(remotePrefix, id);
				const crdtReady = Boolean(crdtDocs[id] && remoteFiles.has(sidecarName));
				if (remoteHash === hash && (!remoteFile?.id || remoteFile.id === id)
					&& (!textNote || crdtReady) && (!binary || remoteFile?.blobHash === hash)) {
					syncedHashes[id] = hash;
					skipped++;
					currentPaths.add(file.path);
					continue;
				}

				const baseline = syncedHashes[id];
				const conflict = Boolean(remoteFile && baseline
					&& hash !== baseline && remoteHash !== baseline);
				// Only the remote side changed. Leave it alone; the download pass will apply it.
				if (remoteFile && baseline && hash === baseline && remoteHash !== baseline) {
					skipped++;
					currentPaths.add(file.path);
					continue;
				}
				if (textNote && (crdtReady || !conflict)) {
					const cr = await this.buildCrdtText(
						auth, bucket, remoteFiles, remotePrefix, remoteName, id,
						new TextDecoder().decode(data), false, crdtDocs, crdtDocHashes,
					);
					if (cr.text !== new TextDecoder().decode(data)) {
						await this.writeLocalFile(file.path, cr.data, file);
						this.log(`Merged: ${file.path}`);
					}
					let didUpload = false;
					if (cr.hash !== cr.remoteHash) {
						const fileId = await uploadFile(upload, remoteName, cr.data, cr.hash, b2Request, id);
						this.recordUploaded(remoteFiles, remoteName, cr.data, cr.hash, fileId, id);
						didUpload = true;
					}
					if (cr.sidecarHash !== cr.remoteSidecarHash) {
						const fileId = await uploadFile(upload, cr.sidecarName, cr.sidecarData, cr.sidecarHash, b2Request);
						this.recordUploaded(remoteFiles, cr.sidecarName, cr.sidecarData, cr.sidecarHash, fileId);
						didUpload = true;
					}
					if (didUpload) {
						appendOp(ownLog, 'put', id, { path: file.path, hash: cr.hash });
						uploaded++;
						this.log(`Uploaded: ${file.path}`);
					} else {
						skipped++;
					}
					crdtDocs[id] = cr.sidecar;
					crdtDocHashes[id] = cr.sidecarHash;
					syncedHashes[id] = cr.hash;
					currentPaths.add(file.path);
					continue;
				}

				if (conflict && remoteFile) {
					const remote = await this.readRemoteData(auth, bucket, remoteFiles, remotePrefix, remoteName);
					const copyPath = await this.createConflictCopy(file.path, remote.data, 'B2');
					this.log(`Conflict copy: ${copyPath}`);
				}

				if (binary) {
					newBlobHash = await this.ensureBlob(
						upload, remoteFiles, remotePrefix, hash, data, uploadedBlobs,
					) ? hash : undefined;
					const pointer = new TextEncoder().encode(JSON.stringify({ b: hash })).buffer as ArrayBuffer;
					const pointerHash = await sha1Hex(pointer);
					const fileId = await uploadFile(upload, remoteName, pointer, pointerHash, b2Request, id, hash);
					this.recordUploaded(remoteFiles, remoteName, pointer, pointerHash, fileId, id, hash);
					uploadedBlobPaths.push({ name: remoteName, hash });
					const oldBlob = remoteFile?.blobHash;
					if (oldBlob && oldBlob !== hash) {
						await this.deleteBlobIfUnused(
							auth, remoteFiles, remotePrefix, oldBlob, remoteName, uploadedBlobPaths,
						);
					}
				} else {
					const fileId = await uploadFile(upload, remoteName, data, hash, b2Request, id);
					this.recordUploaded(remoteFiles, remoteName, data, hash, fileId, id);
				}
				appendOp(ownLog, 'put', id, { path: file.path, hash });
				syncedHashes[id] = hash;
				uploaded++;
				currentPaths.add(file.path);
				this.log(`Uploaded: ${file.path}`);
			} catch (error) {
				if (newBlobHash) {
					try {
						await this.deleteBlobIfUnused(
							auth, remoteFiles, remotePrefix, newBlobHash, '', uploadedBlobPaths,
						);
					} catch {
						// Leave an unreferenced blob for the next cleanup rather than hiding the real error.
					}
					uploadedBlobs.delete(newBlobHash);
				}
				failed++;
				const detail = error instanceof Error ? error.message : String(error);
				this.log(`Failed to upload: ${file.path} (${detail})`);
			}
		}

		this.log('Deleting removed files from B2');
		for (const localPath of previouslyKnown) {
			if (currentPaths.has(localPath)) continue;
			if (!isSyncablePath(localPath, this.settings.syncConfig)) {
				currentPaths.add(localPath);
				continue;
			}
			const remoteName = `${remotePrefix}${localPath}`;
			if (localFiles.has(localPath)) {
				if (remoteFiles.has(remoteName)) currentPaths.add(localPath);
				continue;
			}
			const oldId = fileIds[localPath];
			const oldHash = oldId ? syncedHashes[oldId] : undefined;
			const oldCrdt = oldId ? crdtDocs[oldId] : undefined;
			const oldCrdtHash = oldId ? crdtDocHashes[oldId] : undefined;
			delete fileIds[localPath];
			if (oldId) {
				delete syncedHashes[oldId];
				delete crdtDocs[oldId];
				delete crdtDocHashes[oldId];
			}
			const remoteFile = remoteFiles.get(remoteName);
			if (!remoteFile) continue;
			try {
				await deleteFile(auth, remoteName, remoteFile.fileId, b2Request);
				remoteFiles.delete(remoteName);
				if (!oldId && remoteFile.id) delete syncedHashes[remoteFile.id];
				const sidecar = oldId ? remoteFiles.get(crdtSidecarName(remotePrefix, oldId)) : undefined;
				if (sidecar) {
					await deleteFile(auth, sidecar.fileName, sidecar.fileId, b2Request);
					remoteFiles.delete(sidecar.fileName);
				}
				if (remoteFile.blobHash) {
					await this.deleteBlobIfUnused(
						auth, remoteFiles, remotePrefix, remoteFile.blobHash, remoteFile.fileName, uploadedBlobPaths,
					);
				}
				const deleteId = oldId ?? remoteFile.id;
				const movedInThisSync = deleteId && ownLog.o.some((op) =>
					op.q > opsStart && op.k === 'move' && op.id === deleteId);
				if (deleteId && !movedInThisSync) {
					appendOp(ownLog, 'delete', deleteId, { path: localPath });
				}
				deleted++;
				this.log(`Deleted from B2: ${localPath}`);
			} catch (error) {
				failed++;
				currentPaths.add(localPath);
				if (oldId) {
					fileIds[localPath] = oldId;
					if (oldHash) syncedHashes[oldId] = oldHash;
					if (oldCrdt) crdtDocs[oldId] = oldCrdt;
					if (oldCrdtHash) crdtDocHashes[oldId] = oldCrdtHash;
				}
				const detail = error instanceof Error ? error.message : String(error);
				this.log(`Failed to delete from B2: ${localPath} (${detail})`);
			}
		}

		this.settings.knownRemotePaths = [...currentPaths];
		this.settings.fileIds = fileIds;
		this.settings.syncedHashes = syncedHashes;
		this.settings.crdtDocs = crdtDocs;
		this.settings.crdtDocHashes = crdtDocHashes;
		if (ownLog.q !== opsStart) {
			try {
				await this.writeOpsLog(upload, remotePrefix, ownLog, remoteFiles);
			} catch (error) {
				failed++;
				const detail = error instanceof Error ? error.message : String(error);
				this.log(`Failed to write operation log (${detail})`);
			}
		}
		const manifestChanged = !head.files || remoteManifestSignature(remoteFiles) !== initialManifest;
		if (failed === 0 && (head.token === 'missing' || head.legacyOnly
			|| uploaded > 0 || deleted > 0 || manifestChanged)) {
			const token = randomId();
			try {
				const next = await this.writeRemoteHead(
					upload, remotePrefix, this.settings.opsSite, token, remoteFiles, head.sources,
				);
				this.settings.headToken = next.token;
			} catch (error) {
				failed++;
				const detail = error instanceof Error ? error.message : String(error);
				this.log(`Failed to write remote head (${detail})`);
			}
		} else if (failed === 0) {
			this.settings.headToken = head.token;
		}
		// Failures keep the old head and force a full retry on the next run.
		this.settings.syncedAt = failed > 0 ? 0 : Date.now();
		await this.saveSettings();

		return { uploaded, deleted, skipped, failed };
	}

	async downloadNow(): Promise<void> {
		if (this.syncing) return;
		this.setSyncing(true);
		try {
			const result = await this.downloadFromB2();
			if (result.headSkipped) return;
			const message = `Download complete: ${result.downloaded} downloaded, ${result.deleted} deleted, ${result.skipped} unchanged, ${result.failed} failed`;
			this.log(message);
			new Notice(`BetterSync: ${message}`);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			const message = `Download failed: ${detail}`;
			this.log(message);
			new Notice(`BetterSync: ${message}`);
		} finally {
			this.setSyncing(false);
		}
	}

	private async downloadFromB2(force = false): Promise<{ downloaded: number; deleted: number; skipped: number; failed: number; headSkipped?: boolean }> {
		const auth = await authorizeAccount(this.settings, b2Request);
		const bucket = await findBucket(auth, this.settings.bucket, b2Request);
		if (!bucket) {
			throw new Error(`Bucket "${this.settings.bucket}" was not found or is not accessible.`);
		}

		const prefix = this.settings.prefix.replace(/^\/+|\/+$/g, '');
		const remotePrefix = prefix ? `${prefix}/` : '';
		this.resetForScope(`${this.settings.bucket}/${prefix}`);
		let head = await this.readRemoteHead(auth, bucket, remotePrefix);
		head = await this.compactIfDue(auth, bucket, remotePrefix, head);
		const localChanges = !head.changed && await this.hasLocalChanges();
		if (!force && !head.changed && !localChanges) {
			this.log('Remote head unchanged; sync skipped');
			return { downloaded: 0, deleted: 0, skipped: 0, failed: 0, headSkipped: true };
		}
		if (localChanges) this.log('Local changes detected; syncing');

		const previouslyKnown = new Set(this.settings.knownRemotePaths);
		const forceList = this.settings.syncedAt === 0;

		this.log('Reading remote file list');
		const remoteFiles = head.files && !forceList
			? head.files
			: await listRemoteFiles(auth, bucket.bucketId, remotePrefix, b2Request);
		this.log(`Remote file list: ${remoteFiles.size} files`);
		this.log('Downloading files');

		const localFiles = await this.collectLocalFiles();
		const fileIds = { ...this.settings.fileIds };
		const syncedHashes = { ...this.settings.syncedHashes };
		const crdtDocs = { ...this.settings.crdtDocs };
		const crdtDocHashes = { ...this.settings.crdtDocHashes };
		const currentPaths = new Set<string>();
		let downloaded = 0;
		let skipped = 0;
		let deleted = 0;
		let failed = 0;

		const opsLogs = await this.readOpsLogs(auth, bucket, remoteFiles, remotePrefix);
		const deletes = this.remoteDeletes(opsLogs);
		this.pruneDeletedRemoteFiles(remoteFiles, deletes, remotePrefix);
		const appliedDeletes = await this.applyRemoteDeletes(
			remoteFiles, localFiles, fileIds, syncedHashes, crdtDocs, crdtDocHashes,
			currentPaths, deletes,
		);
		deleted += appliedDeletes.deleted;
		failed += appliedDeletes.failed;

		for (const [remoteName, remoteFile] of remoteFiles) {
			if (!remoteName.startsWith(remotePrefix)) continue;
			const localPath = remoteName.slice(remotePrefix.length);
			if (!localPath || !isSyncablePath(localPath, this.settings.syncConfig)
				|| localPath.startsWith(CRDT_DIR) || localPath.startsWith(OPS_DIR)
				|| localPath.startsWith(BLOBS_DIR) || localPath.startsWith(HEAD_DIR)
				|| localPath.split('/').includes('..')) continue;
			const remoteHash = contentHash(remoteFile);

			const existing = localFiles.get(localPath);
			if (!existing && remoteFile.id) {
				const renamedFrom = Object.entries(fileIds).find(([path, id]) =>
					id === remoteFile.id && localFiles.has(path) && !currentPaths.has(path));
				if (renamedFrom) {
					const [oldPath] = renamedFrom;
					const oldFile = localFiles.get(oldPath)!;
					const oldHash = await sha1Hex(await this.readLocalFile(oldFile));
					if (oldHash === remoteHash) {
						try {
							await this.renameLocalFile(oldFile, localPath);
							localFiles.delete(oldPath);
							localFiles.set(localPath, oldFile);
							delete fileIds[oldPath];
							fileIds[localPath] = remoteFile.id;
							syncedHashes[remoteFile.id] = remoteHash!;
							currentPaths.add(localPath);
							skipped++;
							this.log(`Renamed: ${oldPath} -> ${localPath}`);
							continue;
						} catch (error) {
							failed++;
							currentPaths.add(oldPath);
							const detail = error instanceof Error ? error.message : String(error);
							this.log(`Failed to rename: ${oldPath} -> ${localPath} (${detail})`);
						}
					}
				}
			}

			currentPaths.add(localPath);
			try {
				const file = localFiles.get(localPath);
				let localData: ArrayBuffer | undefined;
				let localHash: string | undefined;
				if (file) {
					localData = await this.readLocalFile(file);
					localHash = await sha1Hex(localData);
					if (localHash === remoteHash) {
						const id = remoteFile.id ?? fileIds[localPath] ?? randomId();
						const sidecarName = crdtSidecarName(remotePrefix, id);
						const sidecar = remoteFiles.get(sidecarName);
						if (isTextNote(localPath) && sidecar && !crdtDocs[id]) {
							const data = await downloadFile(auth, bucket.bucketName, sidecarName, b2Request);
							crdtDocs[id] = new TextDecoder().decode(data);
							crdtDocHashes[id] = sidecar.contentSha1;
						}
						fileIds[localPath] = id;
						syncedHashes[id] = remoteHash!;
						skipped++;
						continue;
					}
				}

				const id = remoteFile.id ?? fileIds[localPath] ?? randomId();
				const sidecarName = crdtSidecarName(remotePrefix, id);
				const crdtReady = Boolean(crdtDocs[id] && remoteFiles.has(sidecarName));
				const textNote = !file?.config && isTextNote(localPath);
				const baseline = syncedHashes[id];
				const conflict = Boolean(file && localData && localHash && baseline
					&& localHash !== baseline && remoteHash !== baseline);
				// Only the local side changed. Leave it alone; the upload pass already sent it.
				if (file && localData && localHash && baseline
					&& localHash !== baseline && remoteHash === baseline) {
					skipped++;
					continue;
				}

				if (textNote && (crdtReady || !conflict)) {
					const cr = await this.buildCrdtText(
						auth, bucket, remoteFiles, remotePrefix, remoteName, id,
						localData ? new TextDecoder().decode(localData) : undefined, true, crdtDocs, crdtDocHashes,
					);
					await this.writeLocalFile(localPath, cr.data, file);
					crdtDocs[id] = cr.sidecar;
					crdtDocHashes[id] = cr.sidecarHash;
					fileIds[localPath] = id;
					syncedHashes[id] = cr.hash;
					downloaded++;
					this.log(`Downloaded: ${localPath}`);
					continue;
				}

				if (conflict) {
					const copyPath = await this.createConflictCopy(localPath, localData!, 'local');
					this.log(`Conflict copy: ${copyPath}`);
				}

				const remote = await this.readRemoteData(auth, bucket, remoteFiles, remotePrefix, remoteName);
				const data = remote.data;
				await this.writeLocalFile(localPath, data, file);
				fileIds[localPath] = id;
				syncedHashes[id] = remote.hash;
				downloaded++;
				this.log(`Downloaded: ${localPath}`);
			} catch (error) {
				failed++;
				const detail = error instanceof Error ? error.message : String(error);
				this.log(`Failed to download: ${localPath} (${detail})`);
			}
		}

		this.log('Deleting removed files');
		for (const localPath of previouslyKnown) {
			if (currentPaths.has(localPath)) continue;
			if (!isSyncablePath(localPath, this.settings.syncConfig)) {
				currentPaths.add(localPath);
				continue;
			}
			const file = localFiles.get(localPath);
			if (!file) continue;
			const id = fileIds[localPath];
			const oldHash = id ? syncedHashes[id] : undefined;
			const oldCrdt = id ? crdtDocs[id] : undefined;
			const oldCrdtHash = id ? crdtDocHashes[id] : undefined;
			try {
				await this.deleteLocalFile(file);
				delete fileIds[localPath];
				if (id) {
					delete syncedHashes[id];
					delete crdtDocs[id];
					delete crdtDocHashes[id];
				}
				deleted++;
				this.log(`Deleted: ${localPath}`);
			} catch (error) {
				failed++;
				if (id && oldHash) syncedHashes[id] = oldHash;
				if (id && oldCrdt) crdtDocs[id] = oldCrdt;
				if (id && oldCrdtHash) crdtDocHashes[id] = oldCrdtHash;
				const detail = error instanceof Error ? error.message : String(error);
				this.log(`Failed to delete: ${localPath} (${detail})`);
			}
		}

		this.settings.knownRemotePaths = [...currentPaths];
		this.settings.fileIds = fileIds;
		this.settings.syncedHashes = syncedHashes;
		this.settings.crdtDocs = crdtDocs;
		this.settings.crdtDocHashes = crdtDocHashes;
		if (failed === 0) {
			if (!head.files || head.legacyOnly) {
				const token = randomId();
				try {
					const upload = await getUploadUrl(auth, bucket.bucketId, b2Request);
					const next = await this.writeRemoteHead(
						upload, remotePrefix, this.settings.opsSite, token, remoteFiles, head.sources,
					);
					this.settings.headToken = next.token;
				} catch (error) {
					failed++;
					const detail = error instanceof Error ? error.message : String(error);
					this.log(`Failed to write remote head (${detail})`);
				}
			} else {
				this.settings.headToken = head.token;
			}
			this.settings.syncedAt = failed > 0 ? 0 : Date.now();
		} else {
			// Failures keep the old head and force a full retry on the next run.
			this.settings.syncedAt = 0;
		}
		await this.saveSettings();

		return { downloaded, deleted, skipped, failed };
	}

	private async readOpsLogs(
		auth: B2Auth,
		bucket: B2Bucket,
		remoteFiles: Map<string, B2RemoteFile>,
		remotePrefix: string,
	): Promise<OpsLog[]> {
		const logs: OpsLog[] = [];
		const dir = `${remotePrefix}${OPS_DIR}`;
		for (const [name] of remoteFiles) {
			if (!name.startsWith(dir) || !name.endsWith('.json')) continue;
			try {
				const data = await downloadFile(auth, bucket.bucketName, name, b2Request);
				logs.push(deserializeOps(new TextDecoder().decode(data)));
			} catch (error) {
				this.log(`Ignoring unreadable operation log: ${name}`);
			}
		}
		return logs;
	}

	private ownOpsLog(logs: OpsLog[]): OpsLog {
		return logs.find((log) => log.s === this.settings.opsSite) ?? createOpsLog(this.settings.opsSite);
	}

	private remoteDeletes(logs: OpsLog[]): Map<string, Op> {
		const all = logs.flatMap((log) => log.o);
		const deletes = new Map<string, Op>();
		for (const op of latestOps(logs)) {
			if (op.k !== 'delete' || op.s === this.settings.opsSite) continue;
			if (superseded(op, all)) continue;
			deletes.set(op.id, op);
		}
		return deletes;
	}

	// A deleted ID must never survive in a stale head manifest. Otherwise a device
	// that has not seen the tombstone will treat the old entry as proof the file
	// still exists, upload it again with the same ID, and supersede the delete.
	private pruneDeletedRemoteFiles(
		remoteFiles: Map<string, B2RemoteFile>,
		deletes: Map<string, Op>,
		remotePrefix: string,
	): void {
		if (!deletes.size) return;
		for (const [name, file] of remoteFiles) {
			if (!file.id || !deletes.has(file.id)) continue;
			remoteFiles.delete(name);
			remoteFiles.delete(crdtSidecarName(remotePrefix, file.id));
		}
	}

	private async applyRemoteDeletes(
		remoteFiles: Map<string, B2RemoteFile>,
		localFiles: Map<string, SyncFile>,
		fileIds: Record<string, string>,
		syncedHashes: Record<string, string>,
		crdtDocs: Record<string, string>,
		crdtDocHashes: Record<string, string>,
		currentPaths: Set<string>,
		deletes: Map<string, Op>,
	): Promise<{ deleted: number; failed: number }> {
		const remoteIds = new Set(
			[...remoteFiles.values()].map((file) => file.id).filter((id): id is string => Boolean(id)),
		);
		let deleted = 0;
		let failed = 0;
		for (const [id] of deletes) {
			if (remoteIds.has(id)) continue;
			const entry = Object.entries(fileIds).find(([, fileId]) => fileId === id);
			if (!entry) continue;
			const [path] = entry;
			if (!isSyncablePath(path, this.settings.syncConfig)) continue;
			const file = localFiles.get(path);
			if (!file) continue;
			try {
				const data = await this.readLocalFile(file);
				const hash = await sha1Hex(data);
				let conflictCopy = '';
				if (syncedHashes[id] && hash !== syncedHashes[id]) {
					conflictCopy = await this.createConflictCopy(path, data, 'B2');
					this.log(`Conflict copy: ${conflictCopy}`);
				}
				await this.deleteLocalFile(file);
				localFiles.delete(path);
				delete fileIds[path];
				delete syncedHashes[id];
				delete crdtDocs[id];
				delete crdtDocHashes[id];
				currentPaths.delete(path);
				deleted++;
				this.log(`Deleted: ${path} (remote delete)${conflictCopy ? ` (conflict copy: ${conflictCopy})` : ''}`);
			} catch (error) {
				failed++;
				const detail = error instanceof Error ? error.message : String(error);
				this.log(`Failed to apply delete: ${path} (${detail})`);
			}
		}
		return { deleted, failed };
	}

	private async readRemoteData(
		auth: B2Auth,
		bucket: B2Bucket,
		remoteFiles: Map<string, B2RemoteFile>,
		remotePrefix: string,
		remoteName: string,
	): Promise<{ data: ArrayBuffer; hash: string }> {
		const remoteFile = remoteFiles.get(remoteName);
		if (!remoteFile) throw new Error(`remote file not found: ${remoteName}`);
		const name = remoteFile.blobHash
			? blobName(remotePrefix, remoteFile.blobHash)
			: remoteName;
		const data = await downloadFile(auth, bucket.bucketName, name, b2Request);
		const hash = await sha1Hex(data);
		const expected = remoteFile.blobHash ?? remoteFile.contentSha1;
		if (hash !== expected) throw new Error('remote checksum mismatch');
		return { data, hash };
	}

	private async ensureBlob(
		upload: B2UploadAuth,
		remoteFiles: Map<string, B2RemoteFile>,
		remotePrefix: string,
		hash: string,
		data: ArrayBuffer,
		uploadedBlobs: Set<string>,
	): Promise<boolean> {
		const name = blobName(remotePrefix, hash);
		if (remoteFiles.has(name) || uploadedBlobs.has(hash)) return false;
		const fileId = await uploadFile(upload, name, data, hash, b2Request);
		this.recordUploaded(remoteFiles, name, data, hash, fileId);
		uploadedBlobs.add(hash);
		return true;
	}

	private async deleteBlobIfUnused(
		auth: B2Auth,
		remoteFiles: Map<string, B2RemoteFile>,
		remotePrefix: string,
		hash: string,
		keepName: string,
		uploadedPaths: { name: string; hash: string }[],
	): Promise<void> {
		const stillUsed = [...remoteFiles.values()].some((file) =>
			file.fileName !== keepName && file.blobHash === hash)
			|| uploadedPaths.some((path) => path.hash === hash && path.name !== keepName);
		if (stillUsed) return;
		const name = blobName(remotePrefix, hash);
		const blob = remoteFiles.get(name);
		if (blob) {
			await deleteFile(auth, name, blob.fileId, b2Request);
			remoteFiles.delete(name);
		}
	}

	private async writeOpsLog(
		upload: B2UploadAuth,
		remotePrefix: string,
		log: OpsLog,
		remoteFiles: Map<string, B2RemoteFile>,
	): Promise<void> {
		const name = opsLogName(remotePrefix, log.s);
		const data = new TextEncoder().encode(serializeOps(log)).buffer as ArrayBuffer;
		const hash = await sha1Hex(data);
		const fileId = await uploadFile(upload, name, data, hash, b2Request);
		this.recordUploaded(remoteFiles, name, data, hash, fileId);
	}

	private async buildCrdtText(
		auth: B2Auth,
		bucket: B2Bucket,
		remoteFiles: Map<string, B2RemoteFile>,
		remotePrefix: string,
		remoteName: string,
		id: string,
		localText: string | undefined,
		preferRemote: boolean,
		crdtDocs: Record<string, string>,
		crdtDocHashes: Record<string, string>,
	): Promise<{
		text: string;
		data: ArrayBuffer;
		hash: string;
		sidecarName: string;
		sidecar: string;
		sidecarData: ArrayBuffer;
		sidecarHash: string;
		remoteHash?: string;
		remoteSidecarHash?: string;
	}> {
		const sidecarName = crdtSidecarName(remotePrefix, id);
		const remoteFile = remoteFiles.get(remoteName);
		const remoteSidecar = remoteFiles.get(sidecarName);
		const cached = crdtDocs[id];
		let doc: CrdtDoc;
		let applyLocal = false;
		if (cached) {
			doc = deserializeDoc(cached);
			applyLocal = localText !== undefined;
		} else if (remoteSidecar) {
			const data = await downloadFile(auth, bucket.bucketName, sidecarName, b2Request);
			doc = deserializeDoc(new TextDecoder().decode(data));
			applyLocal = !preferRemote && localText !== undefined;
		} else {
			const text = preferRemote && remoteFile
				? new TextDecoder().decode(await downloadFile(auth, bucket.bucketName, remoteName, b2Request))
				: localText ?? '';
			doc = createDoc(text, this.settings.crdtSite);
		}
		doc.site = this.settings.crdtSite;
		if (applyLocal && localText !== undefined) applyLocalText(doc, localText);

		if (cached && remoteSidecar && remoteSidecar.contentSha1 !== crdtDocHashes[id]) {
			const data = await downloadFile(auth, bucket.bucketName, sidecarName, b2Request);
			doc = mergeDocs(doc, deserializeDoc(new TextDecoder().decode(data)));
			doc.site = this.settings.crdtSite;
		}
		if (preferRemote && cached && !remoteSidecar && remoteFile) {
			const data = await downloadFile(auth, bucket.bucketName, remoteName, b2Request);
			applyLocalText(doc, new TextDecoder().decode(data));
		}

		const text = renderText(doc);
		const data = new TextEncoder().encode(text).buffer as ArrayBuffer;
		const sidecar = serializeDoc(doc);
		const sidecarData = new TextEncoder().encode(sidecar).buffer as ArrayBuffer;
		return {
			text,
			data,
			hash: await sha1Hex(data),
			sidecarName,
			sidecar,
			sidecarData,
			sidecarHash: await sha1Hex(sidecarData),
			remoteHash: remoteFile?.contentSha1,
			remoteSidecarHash: remoteSidecar?.contentSha1,
		};
	}

	private async createConflictCopy(path: string, data: ArrayBuffer, source: 'B2' | 'local'): Promise<string> {
		const dot = path.lastIndexOf('.');
		const base = dot > 0 ? path.slice(0, dot) : path;
		const extension = dot > 0 ? path.slice(dot) : '';
		const stamp = new Date().toISOString().replace(/[:.]/g, '-');
		let copyPath = `${base} (conflict from ${source} ${stamp})${extension}`;
		let counter = 2;
		while (this.app.vault.getAbstractFileByPath(copyPath)) {
			copyPath = `${base} (conflict from ${source} ${stamp} ${counter})${extension}`;
			counter++;
		}
		if (isConfigPath(path)) {
			await this.ensureConfigFolder(copyPath);
			await this.app.vault.adapter.writeBinary(copyPath, data);
		} else {
			await this.ensureParentFolder(copyPath);
			await this.app.vault.createBinary(copyPath, data);
		}
		return copyPath;
	}

	private async ensureParentFolder(path: string): Promise<void> {
		const parts = path.split('/');
		parts.pop();
		let folder = '';
		for (const part of parts) {
			folder = folder ? `${folder}/${part}` : part;
			if (!this.app.vault.getAbstractFileByPath(folder)) {
				await this.app.vault.createFolder(folder);
			}
		}
	}

	async checkB2Connection(): Promise<void> {
		if (this.syncing) return;
		this.setSyncing(true);
		try {
			const bucket = await testB2Connection(this.settings, b2Request);
			const message = `B2 connection OK: bucket ${bucket.bucketName}`;
			this.log(message);
			new Notice(`BetterSync: ${message}`);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			const message = `B2 connection failed: ${detail}`;
			this.log(message);
			new Notice(`BetterSync: ${message}`);
		} finally {
			this.setSyncing(false);
		}
	}

	async loadSettings(): Promise<void> {
		this.settings = { ...DEFAULT_SETTINGS, ...(await this.loadData()) };
		if (!this.settings.crdtSite) {
			this.settings.crdtSite = randomId();
			await this.saveSettings();
		}
		if (!this.settings.opsSite) {
			this.settings.opsSite = randomId();
			await this.saveSettings();
		}
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	log(message: string): void {
		this.logs.push(message);
		this.view?.addLog(message);
	}

	clearLogs(): void {
		this.logs = [];
		this.view?.clearLogs();
	}

	private setRibbonState(syncing: boolean): void {
		const icon = this.ribbonIcon as HTMLElement & { setIcon?: (name: string) => void };
		icon?.setIcon?.(syncing ? 'loader' : 'refresh-cw');
		icon?.setAttribute('aria-label', `BetterSync: ${syncing ? 'syncing' : 'idle'}`);
		icon?.setAttribute('data-sync-state', syncing ? 'syncing' : 'idle');
	}

	private async activateView(): Promise<void> {
		const leaf = this.app.workspace.getRightLeaf(false) ?? this.app.workspace.getRightLeaf(true);
		if (!leaf) return;
		await leaf.setViewState({ type: VIEW_TYPE_BETTERSYNC, active: true });
		this.app.workspace.revealLeaf(leaf);
	}
}
