// Minimal Obsidian API surface used by the plugin at runtime, for adapter tests.
export class Plugin {}
export class PluginSettingTab {}
export class Setting {}
export class Notice {}
export class TFolder {}

export function normalizePath(path) {
  return path.replace(/^\/+/, '');
}

export function requestUrl() {
  throw new Error('requestUrl is not available in adapter tests');
}
