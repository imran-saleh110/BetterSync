import { requestUrl } from 'obsidian';
import type { RemoteFile } from './types';
import { fromRemotePath, headerSafeJson, sleep } from './util';

export class DropboxError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly summary: string,
  ) {
    super(message);
    this.name = 'DropboxError';
  }

  get auth(): boolean {
    return this.status === 401 || this.status === 403;
  }

  get conflict(): boolean {
    return this.status === 409;
  }

  get retryable(): boolean {
    return this.status === 429 || this.status >= 500 || this.status === 0;
  }
}

export function isCursorReset(error: unknown): boolean {
  return (
    error instanceof DropboxError &&
    error.status === 409 &&
    /reset|cursor|invalid/i.test(error.summary)
  );
}

interface RawOptions {
  arg?: Record<string, unknown>;
  body?: ArrayBuffer;
  host?: 'api' | 'content';
}

interface RawResult {
  json: any;
  arrayBuffer: ArrayBuffer;
  headers: Record<string, string>;
}

function header(headers: Record<string, string>, name: string): string | null {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? headers[key] : null;
}

function errorMessage(status: number, text: string, path: string): DropboxError {
  let summary = text.slice(0, 300);
  try {
    const parsed = JSON.parse(text);
    summary = parsed.error_summary ?? parsed.error?.['.tag'] ?? summary;
  } catch {
    // leave the raw body as the summary
  }
  return new DropboxError(
    `Dropbox ${path} failed (${status}): ${summary}`,
    status,
    String(summary),
  );
}

export class DropboxClient {
  constructor(private readonly token: string) {}

  private async raw(path: string, options: RawOptions = {}): Promise<RawResult> {
    const host = options.host ?? 'api';
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
    };
    if (options.arg) {
      headers['Dropbox-API-Arg'] = headerSafeJson(options.arg);
    }
    if (options.body) {
      headers['Content-Type'] = 'application/octet-stream';
    } else if (host === 'api') {
      headers['Content-Type'] = 'application/json';
    }

    let response;
    try {
      response = await requestUrl({
        url: `https://${host}.dropboxapi.com/2/${path}`,
        method: 'POST',
        headers,
        body: options.body ?? (options.arg && host === 'api' ? JSON.stringify(options.arg) : undefined),
        throw: false,
      });
    } catch (error) {
      throw new DropboxError(String(error), 0, String(error));
    }

    if (response.status < 200 || response.status >= 300) {
      throw errorMessage(response.status, response.text, path);
    }
    return {
      json: response.json,
      arrayBuffer: response.arrayBuffer,
      headers: response.headers,
    };
  }

  /** Retries transient failures only. Conflicts/auth errors go back to the sync loop. */
  private async withRetry<T>(operation: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        if (error instanceof DropboxError && (error.auth || error.conflict || error.status === 400)) {
          throw error;
        }
        if (attempt < 3) {
          await sleep((error instanceof DropboxError && error.status === 429 ? 1500 : 500) * 2 ** attempt);
        }
      }
    }
    throw lastError;
  }

  /** Read the real metadata of a path when our cached view turns out to be wrong. */
  async getMetadata(remotePath: string, root: string): Promise<RemoteFile | null> {
    let result: RawResult;
    try {
      result = await this.withRetry<RawResult>(() =>
        this.raw('files/get_metadata', {
          arg: { path: remotePath, include_deleted: false },
        }),
      );
    } catch (error) {
      if (error instanceof DropboxError && error.conflict) return null;
      throw error;
    }
    const meta = result.json;
    if (meta?.['.tag'] !== 'file' || !meta.path_lower) return null;

    const rel = fromRemotePath(String(meta.path_lower), root);
    if (!rel) return null;
    const rootPrefix = root.replace(/^\/+|\/+$/g, '');
    const display = String(meta.path_display ?? meta.path_lower).replace(/^\/+/, '');
    const displayRel = rootPrefix ? display.slice(rootPrefix.length + 1) : display;
    return {
      remotePath: String(meta.path_lower),
      path: displayRel || rel,
      rev: String(meta.rev),
      hash: String(meta.content_hash ?? ''),
      modified: Date.parse(meta.client_modified) || Date.parse(meta.server_modified) || Date.now(),
    };
  }

  /** Lightweight auth/permission check. */
  async checkToken(): Promise<void> {
    await this.withRetry(() =>
      this.raw('files/list_folder', { arg: { path: '', limit: 1 } }),
    );
  }

  async ensureFolder(root: string): Promise<void> {
    let current = '';
    for (const part of root.split('/').filter(Boolean)) {
      current += '/' + part;
      const path = current;
      try {
        await this.withRetry(() =>
          this.raw('files/create_folder_v2', { arg: { path, autorename: false } }),
        );
      } catch (error) {
        // A conflict means this folder is already there.
        if (!(error instanceof DropboxError && error.conflict)) throw error;
      }
    }
  }

  private collectEntries(
    entries: any[],
    root: string,
    files: Map<string, RemoteFile>,
    deleted: Set<string>,
  ): void {
    const rootPrefix = root.replace(/^\/+|\/+$/g, '');
    for (const entry of entries) {
      const lowerPath = entry?.path_lower;
      if (!lowerPath) continue;
      const rel = fromRemotePath(String(lowerPath), root);
      if (!rel) continue;

      if (entry['.tag'] === 'deleted') {
        deleted.add(rel);
        continue;
      }
      if (entry['.tag'] !== 'file') continue;

      const display = String(entry.path_display ?? lowerPath).replace(/^\/+/, '');
      const displayRel = rootPrefix ? display.slice(rootPrefix.length + 1) : display;
      files.set(rel, {
        remotePath: String(lowerPath),
        path: displayRel || rel,
        rev: String(entry.rev),
        hash: String(entry.content_hash ?? ''),
        modified:
          Date.parse(entry.client_modified) || Date.parse(entry.server_modified) || Date.now(),
      });
    }
  }

  /** First sync (or cursor reset): download the full file list once. */
  async listFolder(root: string): Promise<{ files: Map<string, RemoteFile>; cursor: string }> {
    const files = new Map<string, RemoteFile>();
    const deleted = new Set<string>();
    let cursor: string | null = null;
    let hasMore = false;

    do {
      const arg: Record<string, unknown> = cursor
        ? { cursor }
        : {
            path: root ? '/' + root.replace(/^\/+|\/+$/g, '') : '',
            recursive: true,
            include_deleted: false,
            limit: 2000,
          };
      const result: RawResult = await this.withRetry<RawResult>(() =>
        this.raw(cursor ? 'files/list_folder/continue' : 'files/list_folder', { arg }),
      );
      this.collectEntries(
        Array.isArray(result.json?.entries) ? result.json.entries : [],
        root,
        files,
        deleted,
      );
      cursor = result.json?.cursor ? String(result.json.cursor) : null;
      hasMore = Boolean(result.json?.has_more);
    } while (hasMore && cursor);

    return { files, cursor: cursor ?? '' };
  }

  /** Later syncs: only fetch what changed since the saved cursor. */
  async listChanges(
    cursor: string,
    root: string,
  ): Promise<{ files: Map<string, RemoteFile>; deleted: Set<string>; cursor: string }> {
    const files = new Map<string, RemoteFile>();
    const deleted = new Set<string>();
    let next = cursor;
    let hasMore = false;

    do {
      const result: RawResult = await this.withRetry<RawResult>(() =>
        this.raw('files/list_folder/continue', { arg: { cursor: next } }),
      );
      this.collectEntries(
        Array.isArray(result.json?.entries) ? result.json.entries : [],
        root,
        files,
        deleted,
      );
      next = result.json?.cursor ? String(result.json.cursor) : next;
      hasMore = Boolean(result.json?.has_more);
    } while (hasMore);

    return { files, deleted, cursor: next };
  }

  async download(remotePath: string): Promise<{ data: ArrayBuffer; meta: any }> {
    return this.withRetry(async () => {
      const result = await this.raw('files/download', {
        arg: { path: remotePath },
        host: 'content',
      });
      const rawMeta = header(result.headers, 'Dropbox-API-Result');
      if (!rawMeta) throw new Error('Dropbox download response had no metadata header');
      return { data: result.arrayBuffer, meta: JSON.parse(rawMeta) };
    });
  }

  async upload(
    remotePath: string,
    data: ArrayBuffer,
    expectedRev: string | null,
    mtime: number,
    hash: string,
  ): Promise<any> {
    return this.withRetry(() =>
      this.raw('files/upload', {
        host: 'content',
        body: data,
        arg: {
          path: remotePath,
          mode: expectedRev
            ? { '.tag': 'update', update: expectedRev }
            : { '.tag': 'add' },
          autorename: false,
          strict_conflict: true,
          mute: true,
          client_modified: new Date(mtime).toISOString(),
          content_hash: hash,
        },
      }).then((r) => r.json),
    );
  }

  async delete(remotePath: string, rev: string): Promise<void> {
    await this.withRetry(() =>
      this.raw('files/delete_v2', {
        arg: { path: remotePath, parent_rev: rev },
      }),
    );
  }

  async move(fromPath: string, toPath: string): Promise<void> {
    await this.withRetry(() =>
      this.raw('files/move_v2', {
        arg: { from_path: fromPath, to_path: toPath, autorename: false },
      }),
    );
  }
}
