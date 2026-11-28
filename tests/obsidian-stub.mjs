// Minimal Obsidian API surface used by the plugin at runtime, for adapter tests.

export const notices = [];
const dataStore = new Map();

export class Notice {
	constructor(message) {
		notices.push(message);
		this.message = message;
	}
}

function makeEl() {
	return {
		attrs: {},
		children: [],
		type: '',
		text: '',
		setAttribute(name, value) {
			this.attrs[name] = String(value);
			return this;
		},
		getAttribute(name) {
			return this.attrs[name] ?? null;
		},
		setIcon(name) {
			this.attrs.icon = name;
			return this;
		},
		createEl(tag, options = {}) {
			const child = makeEl();
			child.tag = tag;
			child.text = options.text ?? '';
			this.children.push(child);
			return child;
		},
		empty() {
			this.children = [];
			this.settings = [];
			return this;
		},
	};
}

export class Plugin {
	constructor(app, manifest) {
		this.app = app;
		this.manifest = manifest;
		this.commands = [];
		this.ribbonIcons = [];
		this.views = [];
		this.settingTabs = [];
	}

	addRibbonIcon(icon, title, callback) {
		const el = makeEl();
		el.setAttribute('title', title);
		el.setAttribute('icon', icon);
		this.ribbonIcons.push({ icon, title, callback, el });
		return el;
	}

	addCommand(command) {
		this.commands.push(command);
		return command;
	}

	registerView(type, factory) {
		this.views.push({ type, factory });
		this.app.workspace.viewFactories[type] = factory;
	}

	addSettingTab(tab) {
		this.settingTabs.push(tab);
	}

	async loadData() {
		return dataStore.get(this.manifest.id) ?? {};
	}

	async saveData(data) {
		dataStore.set(this.manifest.id, structuredClone(data));
	}
}

export class PluginSettingTab {
	constructor(app, plugin) {
		this.app = app;
		this.plugin = plugin;
		this.containerEl = makeEl();
	}
}

export class Setting {
	constructor(containerEl) {
		this.containerEl = containerEl;
		this.texts = [];
		containerEl.settings ??= [];
		containerEl.settings.push(this);
	}

	setName(name) {
		this.name = name;
		return this;
	}

	setDesc(desc) {
		this.desc = desc;
		return this;
	}

	addText(setup) {
		const inputEl = makeEl();
		const text = {
			inputEl,
			value: '',
			setValue(value) {
				this.value = value;
				return this;
			},
			onChange(callback) {
				this.callback = callback;
				return this;
			},
		};
		setup(text);
		this.texts.push(text);
		return this;
	}
}

export class ItemView {
	constructor(leaf) {
		this.leaf = leaf;
		this.contentEl = makeEl();
	}
}

export class TFile {
	constructor(path, data) {
		this.path = path;
		this.data = data;
	}
}

export function makeApp() {
	const leaf = {
		setViewState: async (state) => {
			leaf.viewState = state;
			leaf.view = workspace.viewFactories[state.type]?.(leaf);
			await leaf.view?.onOpen();
		},
	};
	const workspace = {
		viewFactories: {},
		rightLeaf: leaf,
		onLayoutReady(callback) { callback(); },
		getRightLeaf() { return leaf; },
		revealLeaf(revealed) { leaf.revealed = revealed === leaf; },
	};
	const files = [];
	const folders = new Set();
	const vault = {
		files,
		folders,
		getFiles() { return files; },
		getAbstractFileByPath(path) {
			return files.find((file) => file.path === path)
				?? (folders.has(path) ? { path } : null);
		},
		async readBinary(file) { return file.data; },
		async createBinary(path, data) {
			const file = new TFile(path, data);
			files.push(file);
			return file;
		},
		async modifyBinary(file, data) { file.data = data; },
		async rename(file, newPath) {
			const index = files.indexOf(file);
			if (index === -1) throw new Error('File not found');
			file.path = newPath;
			return file;
		},
		async delete(file) {
			const index = files.indexOf(file);
			if (index !== -1) files.splice(index, 1);
		},
		async createFolder(path) {
			folders.add(path);
			return { path };
		},
	};
	return { workspace, vault };
}

export function makeManifest() {
	return { id: 'bettersync', name: 'BetterSync', version: '1.0.0' };
}
