import {
	App,
	ItemView,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	TFile,
	WorkspaceLeaf,
} from 'obsidian';
import { randomUUID } from 'crypto';
import https from 'https';
import {
	authorizeAccount,
	B2Credentials,
	B2Request,
	deleteFile,
	downloadFile,
	findBucket,
	getUploadUrl,
	listRemoteFiles,
	sha1Hex,
	testB2Connection,
	uploadFile,
} from './b2';

export const VIEW_TYPE_BETTERSYNC = 'bettersync-view';

export interface BetterSyncSettings extends B2Credentials {
	prefix: string;
	knownRemotePaths: string[];
	knownRemoteScope: string;
	fileIds: Record<string, string>;
}

const DEFAULT_SETTINGS: BetterSyncSettings = {
	bucket: '',
	keyId: '',
	applicationKey: '',
	prefix: 'bettersync',
	knownRemotePaths: [],
	knownRemoteScope: '',
	fileIds: {},
};

type TextFieldKey = 'bucket' | 'keyId' | 'applicationKey' | 'prefix';

const b2Request: B2Request = (options) => new Promise((resolve, reject) => {
	const body = options.body === undefined
		? undefined
		: typeof options.body === 'string'
			? Buffer.from(options.body)
			: Buffer.from(new Uint8Array(options.body));
	const request = https.request(options.url, {
		method: options.method,
		headers: {
			...options.headers,
			...(body ? { 'Content-Length': body.length } : {}),
		},
	}, (response) => {
		const chunks: Buffer[] = [];
		response.on('data', (chunk: Buffer) => chunks.push(chunk));
		response.on('end', () => {
			const buffer = Buffer.concat(chunks);
			const arrayBuffer = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
			let json: unknown = {};
			try {
				json = JSON.parse(buffer.toString('utf8'));
			} catch {
				// Keep an empty object for a non-JSON response.
			}
			resolve({ status: response.statusCode ?? 0, json, arrayBuffer });
		});
	});
	request.on('error', reject);
	if (body) request.write(body);
	request.end();
});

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
		this.contentEl.createEl('h2', { text: 'BetterSync' });
		this.logEl = this.contentEl.createEl('ul');
		for (const message of this.plugin.logs) {
			this.logEl.createEl('li', { text: message });
		}
	}

	addLog(message: string): void {
		this.logEl?.createEl('li', { text: message });
	}

	async onClose(): Promise<void> {
		// Nothing to clean up yet.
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
			id: 'download-now',
			name: 'Download from B2',
			callback: () => this.downloadNow(),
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

		this.registerView(VIEW_TYPE_BETTERSYNC, (leaf) => {
			this.view = new BetterSyncView(leaf, this);
			return this.view;
		});
		this.addSettingTab(new BetterSyncSettingTab(this.app, this));

		this.app.workspace.onLayoutReady(() => { void this.activateView(); });
	}

	async onunload(): Promise<void> {
		// The view is detached automatically when the plugin unloads.
	}

	setSyncing(syncing: boolean): void {
		if (this.syncing === syncing) return;
		this.syncing = syncing;
		this.setRibbonState(syncing);
	}

	async syncNow(): Promise<void> {
		if (this.syncing) return;
		this.setSyncing(true);
		try {
			const result = await this.uploadVaultToB2();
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

	private async uploadVaultToB2(): Promise<{ uploaded: number; deleted: number; skipped: number; failed: number }> {
		const auth = await authorizeAccount(this.settings, b2Request);
		const bucket = await findBucket(auth, this.settings.bucket, b2Request);
		if (!bucket) {
			throw new Error(`Bucket "${this.settings.bucket}" was not found or is not accessible.`);
		}

		const prefix = this.settings.prefix.replace(/^\/+|\/+$/g, '');
		const remotePrefix = prefix ? `${prefix}/` : '';
		const scope = `${this.settings.bucket}/${prefix}`;
		if (this.settings.knownRemoteScope !== scope) {
			this.settings.knownRemotePaths = [];
			this.settings.fileIds = {};
			this.settings.knownRemoteScope = scope;
		}
		const previouslyKnown = new Set(this.settings.knownRemotePaths);

		this.log('Reading remote file list');
		const remoteFiles = await listRemoteFiles(auth, bucket.bucketId, remotePrefix, b2Request);
		this.log(`Remote file list: ${remoteFiles.size} files`);
		this.log('Preparing upload');
		const upload = await getUploadUrl(auth, bucket.bucketId, b2Request);
		this.log('Uploading files');

		const localFiles = new Map(this.app.vault.getFiles().map((file) => [file.path, file]));
		const fileIds = { ...this.settings.fileIds };
		const currentPaths = new Set<string>();
		let uploaded = 0;
		let skipped = 0;
		let deleted = 0;
		let failed = 0;

		for (const file of localFiles.values()) {
			if (file.path.startsWith('.obsidian/')) continue;
			const remoteName = `${remotePrefix}${file.path}`;
			try {
				const data = await this.app.vault.readBinary(file);
				const hash = await sha1Hex(data);
				const remoteFile = remoteFiles.get(remoteName);
				let id = fileIds[file.path];

				if (!id && remoteFile?.contentSha1 === hash && remoteFile.id) {
					id = remoteFile.id;
					fileIds[file.path] = id;
				}

				if (!id) {
					const renamed = Object.entries(fileIds).find(([oldPath, oldId]) => {
						if (localFiles.has(oldPath) || currentPaths.has(oldPath)) return false;
						const oldRemote = remoteFiles.get(`${remotePrefix}${oldPath}`);
						return oldRemote?.contentSha1 === hash && (!oldRemote.id || oldRemote.id === oldId);
					});
					if (renamed) {
						const [oldPath, oldId] = renamed;
						delete fileIds[oldPath];
						fileIds[file.path] = oldId;
						id = oldId;
						this.log(`Renamed: ${oldPath} -> ${file.path}`);
					} else {
						id = randomUUID();
						fileIds[file.path] = id;
					}
				}

				if (remoteFile?.contentSha1 === hash && (!remoteFile.id || remoteFile.id === id)) {
					skipped++;
					currentPaths.add(file.path);
					continue;
				}
				await uploadFile(upload, remoteName, data, hash, b2Request, id);
				uploaded++;
				currentPaths.add(file.path);
				this.log(`Uploaded: ${file.path}`);
			} catch (error) {
				failed++;
				const detail = error instanceof Error ? error.message : String(error);
				this.log(`Failed: ${file.path} (${detail})`);
			}
		}

		this.log('Deleting removed files from B2');
		for (const localPath of previouslyKnown) {
			if (currentPaths.has(localPath)) continue;
			const remoteName = `${remotePrefix}${localPath}`;
			if (localFiles.has(localPath)) {
				if (remoteFiles.has(remoteName)) currentPaths.add(localPath);
				continue;
			}
			const oldId = fileIds[localPath];
			delete fileIds[localPath];
			const remoteFile = remoteFiles.get(remoteName);
			if (!remoteFile) continue;
			try {
				await deleteFile(auth, remoteName, remoteFile.fileId, b2Request);
				deleted++;
				this.log(`Deleted from B2: ${localPath}`);
			} catch (error) {
				failed++;
				currentPaths.add(localPath);
				if (oldId) fileIds[localPath] = oldId;
				const detail = error instanceof Error ? error.message : String(error);
				this.log(`Failed to delete from B2: ${localPath} (${detail})`);
			}
		}

		this.settings.knownRemotePaths = [...currentPaths];
		this.settings.fileIds = fileIds;
		await this.saveSettings();

		return { uploaded, deleted, skipped, failed };
	}

	async downloadNow(): Promise<void> {
		if (this.syncing) return;
		this.setSyncing(true);
		try {
			const result = await this.downloadFromB2();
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

	private async downloadFromB2(): Promise<{ downloaded: number; deleted: number; skipped: number; failed: number }> {
		const auth = await authorizeAccount(this.settings, b2Request);
		const bucket = await findBucket(auth, this.settings.bucket, b2Request);
		if (!bucket) {
			throw new Error(`Bucket "${this.settings.bucket}" was not found or is not accessible.`);
		}

		const prefix = this.settings.prefix.replace(/^\/+|\/+$/g, '');
		const remotePrefix = prefix ? `${prefix}/` : '';
		const scope = `${this.settings.bucket}/${prefix}`;
		if (this.settings.knownRemoteScope !== scope) {
			this.settings.knownRemotePaths = [];
			this.settings.fileIds = {};
			this.settings.knownRemoteScope = scope;
		}
		const previouslyKnown = new Set(this.settings.knownRemotePaths);

		this.log('Reading remote file list');
		const remoteFiles = await listRemoteFiles(auth, bucket.bucketId, remotePrefix, b2Request);
		this.log(`Remote file list: ${remoteFiles.size} files`);
		this.log('Downloading files');

		const localFiles = new Map(this.app.vault.getFiles().map((file) => [file.path, file]));
		const fileIds = { ...this.settings.fileIds };
		const currentPaths = new Set<string>();
		let downloaded = 0;
		let skipped = 0;
		let deleted = 0;
		let failed = 0;

		for (const [remoteName, remoteFile] of remoteFiles) {
			if (!remoteName.startsWith(remotePrefix)) continue;
			const localPath = remoteName.slice(remotePrefix.length);
			if (!localPath || localPath.startsWith('.obsidian/') || localPath.split('/').includes('..')) continue;

			const existing = localFiles.get(localPath);
			if (!existing && remoteFile.id) {
				const renamedFrom = Object.entries(fileIds).find(([path, id]) =>
					id === remoteFile.id && localFiles.has(path) && !currentPaths.has(path));
				if (renamedFrom) {
					const [oldPath] = renamedFrom;
					const oldFile = localFiles.get(oldPath)!;
					const oldHash = await sha1Hex(await this.app.vault.readBinary(oldFile));
					if (oldHash === remoteFile.contentSha1) {
						try {
							await this.ensureParentFolder(localPath);
							await this.app.vault.rename(oldFile, localPath);
							localFiles.delete(oldPath);
							localFiles.set(localPath, oldFile);
							delete fileIds[oldPath];
							fileIds[localPath] = remoteFile.id;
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
				if (file) {
					const localHash = await sha1Hex(await this.app.vault.readBinary(file));
					if (localHash === remoteFile.contentSha1) {
						if (remoteFile.id) fileIds[localPath] = remoteFile.id;
						else fileIds[localPath] ??= randomUUID();
						skipped++;
						continue;
					}
				}

				const data = await downloadFile(auth, bucket.bucketName, remoteName, b2Request);
				if (await sha1Hex(data) !== remoteFile.contentSha1) {
					throw new Error('download checksum mismatch');
				}
				await this.ensureParentFolder(localPath);
				if (file instanceof TFile) {
					await this.app.vault.modifyBinary(file, data);
				} else {
					await this.app.vault.createBinary(localPath, data);
				}
				if (remoteFile.id) fileIds[localPath] = remoteFile.id;
				else fileIds[localPath] ??= randomUUID();
				downloaded++;
				this.log(`Downloaded: ${localPath}`);
			} catch (error) {
				failed++;
				const detail = error instanceof Error ? error.message : String(error);
				this.log(`Failed: ${localPath} (${detail})`);
			}
		}

		this.log('Deleting removed files');
		for (const localPath of previouslyKnown) {
			if (currentPaths.has(localPath)) continue;
			const file = localFiles.get(localPath);
			if (!file) continue;
			try {
				await this.app.vault.delete(file);
				delete fileIds[localPath];
				deleted++;
				this.log(`Deleted: ${localPath}`);
			} catch (error) {
				failed++;
				const detail = error instanceof Error ? error.message : String(error);
				this.log(`Failed to delete: ${localPath} (${detail})`);
			}
		}

		this.settings.knownRemotePaths = [...currentPaths];
		this.settings.fileIds = fileIds;
		await this.saveSettings();

		return { downloaded, deleted, skipped, failed };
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
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	log(message: string): void {
		this.logs.push(message);
		this.view?.addLog(message);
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
