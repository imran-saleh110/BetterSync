const BLOCK_SIZE = 4 * 1024 * 1024;

/** Vault paths are stored lowercase as keys so case-only renames don't duplicate files. */
export function keyOf(relPath: string): string {
  // Dropbox normalizes paths to NFC and folds case; do the same so two
  // equivalent local names never become two competing uploads.
  return cleanRelPath(relPath).normalize('NFC').toLowerCase();
}

export function cleanRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '').normalize('NFC');
}

export function normalizeRoot(root: string): string {
  return cleanRelPath(root).replace(/\/+$/, '');
}

export function toRemotePath(relPath: string, root: string): string {
  const rel = cleanRelPath(relPath);
  const prefix = normalizeRoot(root);
  return '/' + (prefix ? prefix + '/' + rel : rel);
}

/** Returns the lowercase vault-relative path for a Dropbox path inside the configured root. */
export function fromRemotePath(remotePath: string, root: string): string | null {
  const lower = remotePath.replace(/^\/+/, '').toLowerCase();
  const prefix = normalizeRoot(root).toLowerCase();
  if (prefix) {
    if (!lower.startsWith(prefix + '/')) return null;
    return lower.slice(prefix.length + 1);
  }
  return lower;
}

/** Dropbox needs non-ASCII header values escaped (useful for Bangla/Arabic filenames). */
export function headerSafeJson(value: unknown): string {
  const json = JSON.stringify(value);
  return json.replace(/[\u007f-\uffff]/g, (c) =>
    '\\u' + ('0000' + c.charCodeAt(0).toString(16)).slice(-4),
  );
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Same algorithm Dropbox uses for its content_hash field. */
export async function contentHash(data: ArrayBuffer): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new Error('Web Crypto (crypto.subtle) is not available in this Obsidian build.');
  }

  const blockDigests: Uint8Array[] = [];
  for (let offset = 0; offset < data.byteLength; offset += BLOCK_SIZE) {
    const block = data.slice(offset, Math.min(offset + BLOCK_SIZE, data.byteLength));
    blockDigests.push(new Uint8Array(await crypto.subtle.digest('SHA-256', block)));
  }

  const joined = new Uint8Array(blockDigests.length * 32);
  blockDigests.forEach((digest, i) => joined.set(digest, i * 32));
  const final = await crypto.subtle.digest('SHA-256', joined);
  return Array.from(new Uint8Array(final))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

const ALWAYS_IGNORED_PREFIXES = ['.trash/', '.git/'];
const CONFIG_DIR = '.obsidian/';
/** The plugin's own folder holds the Dropbox token and sync state; never sync it. */
const OWN_PLUGIN_PREFIX = '.obsidian/plugins/bettersync/';
const IGNORED_NAMES = ['.ds_store', 'desktop.ini', 'thumbs.db'];

export interface IgnoreOptions {
  /** When false, the whole `.obsidian/` folder is ignored. */
  syncConfig?: boolean;
  /** Vault-relative paths inside `.obsidian/` that must stay local. */
  configExcludes?: string[];
  /** The folder this plugin is installed in, so its token/state never sync. */
  ownPluginDir?: string;
}

function matchesPrefix(path: string, prefix: string): boolean {
  const clean = cleanRelPath(prefix).replace(/\/+$/, '').toLowerCase();
  if (!clean) return false;
  return path === clean || path.startsWith(clean + '/');
}

export function isIgnored(relPath: string, options: IgnoreOptions = {}): boolean {
  const path = keyOf(relPath);
  if (path.endsWith('.bettersync-tmp')) return true;

  // These stay local regardless of the config setting.
  if (ALWAYS_IGNORED_PREFIXES.some((prefix) => path.startsWith(prefix) || path.includes('/' + prefix))) {
    return true;
  }
  if (matchesPrefix(path, OWN_PLUGIN_PREFIX)) return true;
  if (options.ownPluginDir && matchesPrefix(path, options.ownPluginDir)) return true;

  if (path === '.obsidian' || path.startsWith(CONFIG_DIR) || path.includes('/' + CONFIG_DIR)) {
    if (!options.syncConfig) return true;
    // Also ignore nested `.obsidian` folders (e.g. in a subfolder of the vault).
    const rel =
      path === '.obsidian' || path.startsWith(CONFIG_DIR)
        ? path
        : path.slice(path.indexOf(CONFIG_DIR));
    const excludes = options.configExcludes ?? [];
    return excludes.some((exclude) => matchesPrefix(rel, exclude));
  }

  const name = path.split('/').pop() ?? '';
  return IGNORED_NAMES.includes(name);
}

export function parentFolders(relPath: string): string[] {
  const parts = cleanRelPath(relPath).split('/').slice(0, -1);
  const folders: string[] = [];
  let current = '';
  for (const part of parts) {
    current = current ? current + '/' + part : part;
    folders.push(current);
  }
  return folders;
}
