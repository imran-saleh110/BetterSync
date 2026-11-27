// Minimal Obsidian API surface used by the plugin at runtime, for adapter tests.
export class Plugin {}
export class PluginSettingTab {}
export class Setting {}

/** Notices shown during a test, in order (shared with the bundled plugin). */
export const notices = [];
export class Notice {
  constructor(message) {
    notices.push(message);
    this.message = message;
  }
}

export class TFolder {}

export function normalizePath(path) {
  return path.replace(/^\/+/, '');
}

export function requestUrl() {
  throw new Error('requestUrl is not available in adapter tests');
}
