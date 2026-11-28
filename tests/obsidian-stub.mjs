// Minimal Obsidian API surface used by the plugin at runtime, for adapter tests.

export const notices = [];
export const Platform = {
	isDesktop: false,
	isMobile: true,
	isDesktopApp: false,
	isMobileApp: true,
};
const dataStore = new Map();
let requestUrlHandler = null;

export function setRequestUrlHandler(handler) {
	requestUrlHandler = handler;
}

export async function requestUrl(options) {
	if (!requestUrlHandler) throw new Error('No request handler configured');
	const body = options.body === undefined
		? undefined
		: typeof options.body === 'string'
			? options.body
			: new TextDecoder().decode(options.body);
	const bodyBuffer = Buffer.from(options.body ?? '');
	const entry = {
		url: options.url,
		method: options.method ?? 'GET',
		headers: options.headers ?? {},
		body,
		buffer: bodyBuffer,
	};
	const result = await requestUrlHandler(entry);
	const arrayBuffer = result.arrayBuffer
		?? new TextEncoder().encode(JSON.stringify(result.json ?? {})).buffer;
	return {
		status: result.status,
		json: result.json ?? {},
		arrayBuffer,
		text: new TextDecoder().decode(arrayBuffer),
		headers: {},
	};
}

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
		addEventListener(type, callback) {
			this.listeners ??= {};
			(this.listeners[type] ??= []).push(callback);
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

	addToggle(setup) {
		const toggle = {
			value: false,
			setValue(value) {
				this.value = value;
				return this;
			},
			onChange(callback) {
				this.callback = callback;
				return this;
			},
		};
		setup(toggle);
		this.toggle = toggle;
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
		this.stat = { mtime: Number.MAX_SAFE_INTEGER, ctime: 0, size: data?.byteLength ?? 0 };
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
	const adapterFiles = new Map();
	const adapterMtimes = new Map();
	const normalized = (path) => path.replace(/^\/+|\/+$/g, '');
	const parentOf = (path) => normalized(path).split('/').slice(0, -1).join('/');
	const adapter = {
		files: adapterFiles,
		mtimes: adapterMtimes,
		async stat(path) {
			const name = normalized(path);
			if (!adapterFiles.has(name)) throw new Error(`File not found: ${name}`);
			return {
				mtime: adapterMtimes.get(name) ?? Number.MAX_SAFE_INTEGER,
				ctime: 0,
				size: adapterFiles.get(name).byteLength,
			};
		},
		async list(path) {
			const prefix = normalized(path);
			const base = prefix ? `${prefix}/` : '';
			const listed = [];
			const dirs = new Set();
			for (const name of adapterFiles.keys()) {
				if (!name.startsWith(base)) continue;
				const rest = name.slice(base.length);
				const slash = rest.indexOf('/');
				if (slash === -1) listed.push(name);
				else dirs.add(`${base}${rest.slice(0, slash)}`);
			}
			return { files: listed, folders: [...dirs] };
		},
		async exists(path) {
			const name = normalized(path);
			return adapterFiles.has(name) || folders.has(name)
				|| [...adapterFiles.keys()].some((key) => key.startsWith(`${name}/`));
		},
		async mkdir(path) {
			folders.add(normalized(path));
		},
		async readBinary(path) {
			const name = normalized(path);
			if (!adapterFiles.has(name)) throw new Error(`File not found: ${name}`);
			return adapterFiles.get(name);
		},
		async writeBinary(path, data) {
			const name = normalized(path);
			adapterFiles.set(name, data);
			const parent = parentOf(name);
			if (parent) folders.add(parent);
		},
		async rename(oldPath, newPath) {
			const from = normalized(oldPath);
			const to = normalized(newPath);
			if (!adapterFiles.has(from)) throw new Error(`File not found: ${from}`);
			adapterFiles.set(to, adapterFiles.get(from));
			adapterFiles.delete(from);
			const parent = parentOf(to);
			if (parent) folders.add(parent);
		},
		async remove(path) {
			adapterFiles.delete(normalized(path));
		},
	};
	vault.adapter = adapter;
	return { workspace, vault };
}

export function makeManifest() {
	return { id: 'bettersync', name: 'BetterSync', version: '1.0.0' };
}
