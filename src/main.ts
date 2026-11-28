import {
	App,
	ItemView,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	WorkspaceLeaf,
} from 'obsidian';

export const VIEW_TYPE_BETTERSYNC = 'bettersync-view';

export interface BetterSyncSettings {
	bucket: string;
	keyId: string;
	applicationKey: string;
	prefix: string;
}

const DEFAULT_SETTINGS: BetterSyncSettings = {
	bucket: '',
	keyId: '',
	applicationKey: '',
	prefix: 'bettersync',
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

		this.ribbonIcon = this.addRibbonIcon('refresh-cw', 'BetterSync: idle', () => {
			void this.syncNow();
		});
		this.setRibbonState(false);

		this.addCommand({
			id: 'sync-now',
			name: 'Sync now',
			callback: () => { void this.syncNow(); },
		});
		this.addCommand({
			id: 'show-sync-panel',
			name: 'Show sync panel',
			callback: () => { void this.activateView(); },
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
			this.log('Sync is not implemented yet');
			new Notice('BetterSync: sync is not implemented yet');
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
