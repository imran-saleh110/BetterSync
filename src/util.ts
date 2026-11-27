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

const IGNORED_PREFIXES = ['.obsidian/', '.trash/', '.git/'];
const IGNORED_NAMES = ['.ds_store', 'desktop.ini', 'thumbs.db'];

export function isIgnored(relPath: string): boolean {
  const path = keyOf(relPath);
  if (path.endsWith('.obsync-tmp')) return true;
  if (IGNORED_PREFIXES.some((prefix) => path.startsWith(prefix) || path.includes('/' + prefix))) {
    return true;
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
