import {
	App,
	ItemView,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	WorkspaceLeaf,
} from 'obsidian';
import https from 'https';
import {
	authorizeAccount,
	B2Credentials,
	B2Request,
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
}

const DEFAULT_SETTINGS: BetterSyncSettings = {
	bucket: '',
	keyId: '',
	applicationKey: '',
	prefix: 'bettersync',
};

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
			const text = Buffer.concat(chunks).toString('utf8');
			let json: unknown = {};
			try {
				json = JSON.parse(text);
			} catch {
				// Keep an empty object for a non-JSON response.
			}
			resolve({ status: response.statusCode ?? 0, json });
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
			key: keyof BetterSyncSettings,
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
			const message = `Upload complete: ${result.uploaded} uploaded, ${result.skipped} unchanged, ${result.failed} failed`;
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

	private async uploadVaultToB2(): Promise<{ uploaded: number; skipped: number; failed: number }> {
		const auth = await authorizeAccount(this.settings, b2Request);
		const bucket = await findBucket(auth, this.settings.bucket, b2Request);
		if (!bucket) {
			throw new Error(`Bucket "${this.settings.bucket}" was not found or is not accessible.`);
		}

		const prefix = this.settings.prefix.replace(/^\/+|\/+$/g, '');
		const remotePrefix = prefix ? `${prefix}/` : '';
		this.log('Reading remote file list');
		const remoteFiles = await listRemoteFiles(auth, bucket.bucketId, remotePrefix, b2Request);
		this.log(`Remote file list: ${remoteFiles.size} files`);
		this.log('Preparing upload');
		const upload = await getUploadUrl(auth, bucket.bucketId, b2Request);
		this.log('Uploading files');

		let uploaded = 0;
		let skipped = 0;
		let failed = 0;

		for (const file of this.app.vault.getFiles()) {
			if (file.path.startsWith('.obsidian/')) continue;
			const remoteName = `${remotePrefix}${file.path}`;
			try {
				const data = await this.app.vault.readBinary(file);
				const hash = await sha1Hex(data);
				if (remoteFiles.get(remoteName) === hash) {
					skipped++;
					continue;
				}
				await uploadFile(upload, remoteName, data, hash, b2Request);
				uploaded++;
				this.log(`Uploaded: ${file.path}`);
			} catch (error) {
				failed++;
				const detail = error instanceof Error ? error.message : String(error);
				this.log(`Failed: ${file.path} (${detail})`);
			}
		}

		return { uploaded, skipped, failed };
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
