import {
  App,
  DataAdapter,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TAbstractFile,
  TFolder,
  normalizePath,
} from 'obsidian';
import { DropboxClient, DropboxError, isCursorReset } from './dropbox';
import { checkDownloadTarget, planSync, pruneTombstones, resolveUploadConflict } from './sync';
import {
  emptyState,
  type Action,
  type LocalFile,
  type BetterSyncSettings,
  type RemoteFile,
  type SyncState,
} from './types';
import {
  cleanRelPath,
  contentHash,
  isIgnored,
  keyOf,
  parentFolders,
  sleep,
  toRemotePath,
} from './util';

const DEFAULT_SETTINGS: BetterSyncSettings = {
  token: '',
  remoteRoot: '/bettersync',
  autoSync: true,
  syncConfig: true,
  // Device-specific / regenerated files that should not follow the vault around.
  configExcludes: [
    '.obsidian/workspace.json',
    '.obsidian/workspace-mobile.json',
    '.obsidian/cache',
  ],
};

class SkipAction extends Error {}

class RemoteWinsError extends Error {
  constructor(readonly remote: RemoteFile) {
    super('remote file is newer');
    this.name = 'RemoteWinsError';
  }
}

/** Dropbox accepts at most 150 MB per files/upload or files/download request. */
const MAX_SINGLE_REQUEST_BYTES = 150 * 1024 * 1024;

class LargeFileError extends Error {
  constructor(readonly path: string, readonly size: number) {
    const mb = (size / (1024 * 1024)).toFixed(1);
    super(`BetterSync: skipped ${path} (${mb} MB) because it exceeds Dropbox's 150 MB single-request limit`);
    this.name = 'LargeFileError';
  }
}

function checkSingleRequestSize(path: string, size: number): void {
  if (size > MAX_SINGLE_REQUEST_BYTES) throw new LargeFileError(path, size);
}

interface ActionResult {
  rev?: string;
  localSize?: number;
  remotePath?: string;
}

interface SyncProgress {
  done: number;
  total: number;
  file?: string;
}

export default class BetterSyncPlugin extends Plugin {
  config: BetterSyncSettings = { ...DEFAULT_SETTINGS };
  private state: SyncState = emptyState();
  private syncChain: Promise<void> = Promise.resolve();
  private stateChain: Promise<void> = Promise.resolve();
  private syncTimer: number | null = null;
  private startupTimer: number | null = null;
  private lastNotice = 0;
  /** Public so the settings tab can reset the warning when the token changes. */
  authWarned = false;
  private running = false;
  private ribbonEl: HTMLElement | null = null;
  private statusEl: HTMLElement | null = null;
  private statusTextEl: HTMLElement | null = null;
  private statusMode: 'idle' | 'queued' | 'syncing' | 'error' = 'idle';
  private statusDetail = '';
  private progress: SyncProgress = { done: 0, total: 0 };
  private progressEl: HTMLElement | null = null;
  private startupSyncDone = false;
  private lastSyncAt = 0;
  private ensuredRoot = '';
  /** Paths written by us recently; their vault events are not user changes. */
  private suppressedWrites = new Map<string, number>();

  async onload(): Promise<void> {
    await this.loadSettings();
    await this.loadState();
    await this.recoverInterruptedWrites();

    this.addSettingTab(new BetterSyncSettingTab(this.app, this));
    this.addCommand({
      id: 'sync-now',
      name: 'Sync now',
      callback: () => this.enqueueSync(true),
    });
    this.addCommand({
      id: 'test-token',
      name: 'Test Dropbox token',
      callback: () => void this.testToken(),
    });
    this.addCommand({
      id: 'reset-sync-state',
      name: 'Reset sync state (treat both sides as new)',
      callback: () => void this.resetSyncState(),
    });

    this.ribbonEl = this.addRibbonIcon('refresh-cw', 'BetterSync: sync now', () => {
      this.enqueueSync(true);
    });

    this.statusEl = this.addStatusBarItem();
    // Keep the text in its own child: statusEl.setText() replaces all children
    // and would otherwise remove the progress bar on every refresh.
    this.statusTextEl = this.statusEl.createEl('span', { cls: 'bettersync-status-text' });
    this.progressEl = this.statusEl.createEl('div', { cls: 'bettersync-progress' });
    this.progressEl.createEl('div', { cls: 'bettersync-progress-bar' });
    this.refreshStatus();
    this.registerInterval(window.setInterval(() => this.refreshStatus(), 30_000));

    this.registerEvent(this.app.vault.on('modify', (file) => this.onLocalChange(file)));
    this.registerEvent(this.app.vault.on('create', (file) => this.onLocalChange(file)));
    this.registerEvent(this.app.vault.on('delete', (file) => this.onDelete(file)));
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => this.onRename(file, oldPath)));

    // Mobile layouts can be late (or never report ready if the app starts in the
    // background). Keep a fallback timer so auto sync still starts either way.
    this.scheduleStartupSync(5000);
    this.app.workspace.onLayoutReady(() => this.scheduleStartupSync(1000));
  }

  onunload(): void {
    if (this.syncTimer !== null) clearTimeout(this.syncTimer);
    if (this.startupTimer !== null) clearTimeout(this.startupTimer);
  }

  private async loadSettings(): Promise<void> {
    const saved = (await this.loadData()) as Partial<BetterSyncSettings> | null;
    const excludes = Array.isArray(saved?.configExcludes)
      ? saved.configExcludes.filter((value): value is string => typeof value === 'string')
      : [...DEFAULT_SETTINGS.configExcludes];
    this.config = {
      ...DEFAULT_SETTINGS,
      ...(saved ?? {}),
      configExcludes: excludes.map((value) => cleanRelPath(value).replace(/\/+$/, '')).filter(Boolean),
    };
  }

  /** Paths that must never be read from or written to Dropbox. */
  private ignored(relPath: string): boolean {
    return isIgnored(relPath, {
      syncConfig: this.config.syncConfig,
      configExcludes: this.config.configExcludes,
      ownPluginDir: this.manifest.dir ?? '',
    });
  }

  /**
   * Some mobile adapters reject a leading slash for the vault root (or require
   * one), so try both spellings before giving up on a folder listing.
   */
  private async listAdapterFolder(
    adapter: DataAdapter,
    folder: string,
  ): Promise<{ files: string[]; folders: string[] } | null> {
    const root = folder === '/' || folder === '';
    const candidates = root ? ['/', ''] : [folder, '/' + folder];
    for (const candidate of candidates) {
      try {
        return await adapter.list(candidate);
      } catch {
        // Try the other spelling.
      }
    }
    return null;
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.config);
  }

  /** A conflict means our cached remote view was stale; next sync must list everything. */
  private invalidateRemoteView(): void {
    this.state.cursor = '';
    this.state.cursorRoot = '';
    this.state.lastFullList = 0;
    this.ensuredRoot = '';
    void this.persistState();
  }

  async testToken(): Promise<void> {
    if (!this.config.token) {
      this.notify('BetterSync: add a Dropbox token first.', true);
      return;
    }
    try {
      await new DropboxClient(this.config.token).checkToken();
      this.notify('BetterSync: token works.', true);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.notify(`BetterSync token test failed: ${message}`, true);
    }
  }

  /** Forget what was synced. The next sync treats Dropbox and the vault as brand new. */
  async resetSyncState(): Promise<void> {
    if (this.running) {
      this.notify('BetterSync: wait for the current sync to finish, then reset.', true);
      return;
    }
    this.state = emptyState();
    this.ensuredRoot = '';
    this.lastSyncAt = 0;
    await this.persistState();
    this.setStatus('idle');
    this.notify('BetterSync: sync state reset. Next sync starts from scratch.', true);
    this.enqueueSync(true);
  }

  /** Force a full remote listing on the next run (used after ignore-rule changes). */
  requestFullSync(): void {
    this.invalidateRemoteView();
    this.enqueueSync(true);
  }

  private notify(message: string, always = false): void {
    if (always || Date.now() - this.lastNotice > 5000) {
      new Notice(message);
      this.lastNotice = Date.now();
    }
  }

  private setStatus(mode: typeof this.statusMode, detail = ''): void {
    this.statusMode = mode;
    this.statusDetail = detail;
    // Progress is only meaningful while a run is in flight; clear it otherwise.
    if (mode !== 'syncing') this.progress = { done: 0, total: 0 };
    this.refreshStatus();
  }

  private setProgress(done: number, total: number, file = ''): void {
    this.progress = { done, total, file };
    this.refreshStatus();
  }

  private static ago(timestamp: number): string {
    if (!timestamp) return 'never';
    const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
    if (seconds < 60) return `${seconds}s ago`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    return `${Math.floor(minutes / 60)}h ago`;
  }

  private refreshStatus(): void {
    const active = this.statusMode === 'syncing' || this.statusMode === 'queued';
    const { done = 0, total = 0, file = '' } = this.progress ?? {};
    const showProgress = this.statusMode === 'syncing' && total > 0;
    const count = showProgress ? ` ${done}/${total}` : '';
    const currentFile = showProgress && file ? ` · ${file}` : '';

    if (this.ribbonEl) {
      this.ribbonEl.classList.toggle('bettersync-syncing', active);
      const label = showProgress
        ? `BetterSync: syncing ${done}/${total}${currentFile}`
        : active
          ? 'BetterSync: syncing…'
          : 'BetterSync: sync now';
      this.ribbonEl.setAttribute('aria-label', label);
      this.ribbonEl.setAttribute('title', label);
    }
    if (!this.statusEl) return;

    const detail = this.statusDetail ? ` · ${this.statusDetail}` : '';
    let text: string;
    switch (this.statusMode) {
      case 'queued':
        text = `BetterSync: queued${detail}`;
        break;
      case 'syncing':
        text = `BetterSync: syncing${count}${currentFile}${detail}`;
        break;
      case 'error':
        text = `BetterSync: error${detail}`;
        break;
      default:
        text = `BetterSync: idle · last ${BetterSyncPlugin.ago(this.lastSyncAt)}`;
    }
    (this.statusTextEl ?? this.statusEl).setText(text);
    this.statusEl.classList.toggle('bettersync-status-active', active);
    this.statusEl.classList.toggle('bettersync-status-error', this.statusMode === 'error');

    if (this.progressEl) {
      this.progressEl.style.display = showProgress ? '' : 'none';
      const bar = this.progressEl.firstElementChild as HTMLElement | null;
      if (bar && showProgress) {
        bar.style.width = `${Math.min(100, Math.round((done / total) * 100))}%`;
      }
    }
  }

  private statePath(name = 'state.json'): string {
    return normalizePath(`${this.manifest.dir}/${name}`);
  }

  private async loadState(): Promise<void> {
    const adapter = this.app.vault.adapter;
    for (const name of ['state.json', 'state.json.bak']) {
      try {
        const parsed = JSON.parse(await adapter.read(this.statePath(name)));
        if (parsed?.version === 1 && parsed.files && typeof parsed.files === 'object') {
          this.state = {
            ...emptyState(),
            ...parsed,
            pendingMoves: Array.isArray(parsed.pendingMoves) ? parsed.pendingMoves : [],
            pendingDeletes: parsed.pendingDeletes ?? {},
            dirty: parsed.dirty ?? {},
            cursor: parsed.cursor ?? null,
            cursorRoot: parsed.cursorRoot ?? '',
            lastFullList: parsed.lastFullList,
          };
          this.lastSyncAt = parsed.lastSyncAt ?? 0;
          return;
        }
      } catch {
        // try the backup, then start fresh
      }
    }
    this.state = emptyState();
  }

  /** Atomic state writes: temp file -> backup -> rename, so a crash never truncates state. */
  private persistState(): Promise<void> {
    this.stateChain = this.stateChain.catch(() => undefined).then(async () => {
      const adapter = this.app.vault.adapter;
      const tmp = this.statePath('state.json.tmp');
      const main = this.statePath();
      const backup = this.statePath('state.json.bak');
      const json = JSON.stringify(this.state);
      await adapter.write(tmp, json);
      try {
        if (await adapter.exists(main)) {
          // adapter.copy() uses COPYFILE_EXCL, so an old backup must go first.
          if (await adapter.exists(backup)) await adapter.remove(backup);
          await adapter.copy(main, backup);
        }
      } catch {
        // backup is best-effort
      }
      // Obsidian's adapter.rename() refuses to overwrite an existing destination
      // ("Destination file already exists!"), so replace the file explicitly.
      try {
        await adapter.rename(tmp, main);
      } catch {
        if (await adapter.exists(main)) await adapter.remove(main);
        try {
          await adapter.rename(tmp, main);
        } catch {
          // Some adapters cannot rename over anything; fall back to a direct write.
          await adapter.write(main, json);
          try {
            await adapter.remove(tmp);
          } catch {
            // a leftover temp file is harmless
          }
        }
      }
    });
    return this.stateChain;
  }

  /** Schedule the one startup sync. Later calls only shorten the delay. */
  private scheduleStartupSync(delay: number): void {
    if (this.startupSyncDone || !this.config.autoSync) return;
    if (this.startupTimer !== null) clearTimeout(this.startupTimer);
    if (this.statusMode === 'idle') this.setStatus('queued', 'starting…');
    this.startupTimer = window.setTimeout(() => {
      this.startupTimer = null;
      if (this.startupSyncDone || !this.config.autoSync) return;
      this.startupSyncDone = true;
      this.enqueueSync(false);
    }, delay);
  }

  private scheduleSync(delay: number): void {
    if (!this.config.autoSync) return;
    if (this.statusMode === 'idle') this.setStatus('queued');
    if (this.syncTimer !== null) clearTimeout(this.syncTimer);
    this.syncTimer = window.setTimeout(() => {
      this.syncTimer = null;
      this.enqueueSync(false);
    }, delay);
  }

  /** Public so the settings tab can offer a manual sync button on mobile. */
  enqueueSync(manual: boolean): void {
    if (this.running && manual) {
      this.scheduleSync(1000);
      return;
    }
    this.syncChain = this.syncChain.catch(() => undefined).then(() => this.runSync(manual));
  }

  /** Ignore vault events caused by our own writes (they arrive via the file watcher). */
  private suppressWrite(paths: string[]): void {
    const at = Date.now();
    for (const path of paths) this.suppressedWrites.set(keyOf(path), at);
  }

  private isSuppressed(path: string): boolean {
    const key = keyOf(path);
    const at = this.suppressedWrites.get(key);
    if (!at) return false;
    // Watchers can deliver an event a few seconds after the write completed.
    if (Date.now() - at > 10_000) {
      this.suppressedWrites.delete(key);
      return false;
    }
    return true;
  }

  private onLocalChange(file: TAbstractFile): void {
    // Folders are not synced (Dropbox folders are created on demand), and marking
    // them dirty would leave entries that never match a file action.
    if (file instanceof TFolder) return;
    if (this.ignored(file.path) || this.isSuppressed(file.path)) return;
    this.state.dirty[keyOf(file.path)] = Date.now();
    void this.persistState();
    this.scheduleSync(1200);
  }

  private onDelete(file: TAbstractFile): void {
    if (file instanceof TFolder) return;
    if (this.ignored(file.path) || this.isSuppressed(file.path)) return;
    const key = keyOf(file.path);
    this.state.pendingDeletes[key] = Date.now();
    delete this.state.dirty[key];
    void this.persistState();
    this.scheduleSync(1200);
  }

  private onRename(file: TAbstractFile, oldPath: string): void {
    if (this.ignored(oldPath) && this.ignored(file.path)) return;
    if (this.isSuppressed(oldPath) && this.isSuppressed(file.path)) return;

    if (file instanceof TFolder) {
      const oldPrefix = keyOf(oldPath) + '/';
      const newFolder = file.path.replace(/\/+$/, '');
      for (const [key, record] of Object.entries(this.state.files)) {
        if (!key.startsWith(oldPrefix)) continue;
        const suffix = key.slice(oldPrefix.length);
        const oldLocal = record.localPath || oldPath.replace(/\/+$/, '') + '/' + suffix;
        this.state.pendingMoves.push({
          from: oldLocal,
          to: newFolder + '/' + suffix,
        });
      }
    } else {
      this.state.pendingMoves.push({ from: oldPath, to: file.path });
    }

    const oldKey = keyOf(oldPath);
    const newKey = keyOf(file.path);
    delete this.state.pendingDeletes[newKey];
    if (this.state.dirty[oldKey]) {
      this.state.dirty[newKey] = this.state.dirty[oldKey];
      delete this.state.dirty[oldKey];
    } else {
      this.state.dirty[newKey] = Date.now();
    }
    void this.persistState();
    this.scheduleSync(1200);
  }

  private async scanLocal(): Promise<Map<string, LocalFile>> {
    const files = new Map<string, LocalFile>();
    const adapter = this.app.vault.adapter;

    const addFile = async (path: string, stat: { mtime: number; size: number }): Promise<void> => {
      const key = keyOf(path);
      if (files.has(key)) return;
      const record = this.state.files[key];
      const cached =
        record &&
        !record.deleted &&
        !this.state.dirty[key] &&
        record.localMtime === stat.mtime &&
        record.localSize === stat.size &&
        Boolean(record.hash);
      const hash = cached ? record.hash : await contentHash(await adapter.readBinary(path));
      files.set(key, { path, hash, mtime: stat.mtime });
    };

    for (const file of this.app.vault.getFiles()) {
      if (this.ignored(file.path)) continue;
      await addFile(file.path, file.stat);
    }

    // Obsidian normally indexes `.obsidian/` too, but walk it through the adapter
    // as a fallback so config sync does not depend on that detail.
    if (this.config.syncConfig) {
      await this.scanConfigFolder(adapter, '.obsidian', addFile);
    }
    return files;
  }

  private async scanConfigFolder(
    adapter: DataAdapter,
    folder: string,
    addFile: (path: string, stat: { mtime: number; size: number }) => Promise<void>,
  ): Promise<void> {
    const listing = await this.listAdapterFolder(adapter, folder);
    if (!listing) return;
    for (const path of listing.files) {
      if (this.ignored(path)) continue;
      try {
        const stat = await adapter.stat(path);
        if (stat) await addFile(path, stat);
      } catch {
        // the file vanished between listing and stat
      }
    }
    for (const child of listing.folders) {
      const path = cleanRelPath(child).replace(/\/+$/, '');
      if (this.ignored(path)) continue;
      await this.scanConfigFolder(adapter, path, addFile);
    }
  }

  private async readLocal(path: string): Promise<{ data: ArrayBuffer; hash: string }> {
    const data = await this.app.vault.adapter.readBinary(path);
    return { data, hash: await contentHash(data) };
  }

  /** Hash of a local file, or null when it does not exist. */
  private async localHashOrNull(path: string): Promise<string | null> {
    const adapter = this.app.vault.adapter;
    if (!(await adapter.exists(path))) return null;
    return (await this.readLocal(path)).hash;
  }

  private async writeLocal(path: string, data: ArrayBuffer, hash: string, mtime: number): Promise<void> {
    const adapter = this.app.vault.adapter;
    for (const folder of parentFolders(path)) {
      try {
        await adapter.mkdir(normalizePath(folder));
      } catch {
        // already exists
      }
    }

    const fresh = path + '.new.bettersync-tmp';
    const backup = path + '.old.bettersync-tmp';
    const legacy = path + '.bettersync-tmp';
    this.suppressWrite([path, fresh, backup, legacy]);
    await this.removeIfExists(legacy);

    await adapter.writeBinary(fresh, data, { mtime });
    const writtenHash = await contentHash(await adapter.readBinary(fresh));
    if (writtenHash !== hash) throw new Error(`Write verification failed for ${path}`);

    const hadOriginal = await adapter.exists(path);
    if (hadOriginal) {
      await this.removeIfExists(backup);
      // Move the original aside rather than deleting it. If the replacement
      // fails (or we crash), the original can still be restored.
      await adapter.rename(path, backup);
    }

    try {
      await adapter.rename(fresh, path);
    } catch (error) {
      if (hadOriginal && (await adapter.exists(backup)) && !(await adapter.exists(path))) {
        await adapter.rename(backup, path);
      }
      throw error;
    }

    const finalHash = await contentHash(await adapter.readBinary(path));
    if (finalHash !== hash) {
      if (hadOriginal && (await adapter.exists(backup))) {
        await this.removeIfExists(path);
        await adapter.rename(backup, path);
      }
      throw new Error(`Final verification failed for ${path}`);
    }
    await this.removeIfExists(backup);
  }

  private async removeIfExists(path: string): Promise<void> {
    try {
      if (await this.app.vault.adapter.exists(path)) await this.app.vault.adapter.remove(path);
    } catch {
      // best effort; leftover temp files are cleaned up at startup
    }
  }

  /** Restore or discard temp files left behind by an interrupted write. */
  private async recoverInterruptedWrites(): Promise<void> {
    const adapter = this.app.vault.adapter;
    const bases = new Set<string>();

    const collect = async (folder: string): Promise<void> => {
      const listing = await this.listAdapterFolder(adapter, folder);
      if (!listing) return;
      for (const file of listing.files) {
        if (!file.endsWith('.bettersync-tmp')) continue;
        const base = file.slice(0, -'.bettersync-tmp'.length).replace(/\.(new|old)$/, '');
        if (base) bases.add(base);
      }
      for (const child of listing.folders) {
        const normalized = cleanRelPath(child).replace(/\/+$/, '');
        if (this.ignored(normalized)) continue;
        await collect(normalized);
      }
    };

    await collect('/');

    const exists = async (path: string): Promise<boolean> => {
      try {
        return await adapter.exists(path);
      } catch {
        return false;
      }
    };

    for (const base of bases) {
      const fresh = base + '.new.bettersync-tmp';
      const backup = base + '.old.bettersync-tmp';
      const legacy = base + '.bettersync-tmp';

      if (await exists(base)) {
        // The replacement completed; any temp file is stale.
        await this.removeIfExists(fresh);
        await this.removeIfExists(backup);
        await this.removeIfExists(legacy);
        continue;
      }

      // No live file: restore the previous content if we have a verified copy.
      // A bare `fresh` temp may be a partial write, so discard it and let the
      // next sync download the file again instead of restoring unverified bytes.
      const source = (await exists(backup)) ? backup : (await exists(legacy)) ? legacy : null;
      if (!source || this.ignored(base)) {
        await this.removeIfExists(fresh);
        await this.removeIfExists(legacy);
        await this.removeIfExists(backup);
        continue;
      }
      try {
        const data = await adapter.readBinary(source);
        let mtime = Date.now();
        try {
          mtime = (await adapter.stat(source))?.mtime ?? mtime;
        } catch {
          // keep the current time
        }
        await this.writeLocal(base, data, await contentHash(data), mtime);
      } catch (error) {
        // Leave the backup in place so the next launch can try again.
        console.warn('BetterSync: could not recover', base, error);
      }
    }
  }

  private async processMoves(
    client: DropboxClient,
    local: Map<string, LocalFile>,
    remote: Map<string, RemoteFile>,
  ): Promise<boolean> {
    const moves = this.state.pendingMoves.slice();
    if (moves.length === 0) return false;

    let changed = false;
    for (const move of moves) {
      const fromKey = keyOf(move.from);
      const toKey = keyOf(move.to);
      try {
        if (remote.has(fromKey) && local.has(toKey)) {
          await client.move(
            toRemotePath(move.from, this.config.remoteRoot),
            toRemotePath(move.to, this.config.remoteRoot),
          );
          const record = this.state.files[fromKey];
          if (record) {
            this.state.files[toKey] = {
              ...record,
              localPath: local.get(toKey)?.path ?? move.to,
            };
            delete this.state.files[fromKey];
          }
          delete this.state.pendingDeletes[fromKey];
          delete this.state.pendingDeletes[toKey];
          changed = true;
        }
      } catch (error) {
        if (error instanceof DropboxError && error.auth) throw error;
        // Fall back to the normal diff: delete the old remote path, upload the new one.
      }
      const index = this.state.pendingMoves.indexOf(move);
      if (index !== -1) this.state.pendingMoves.splice(index, 1);
    }
    await this.persistState();
    return changed;
  }

  private async executeAction(client: DropboxClient, action: Action): Promise<ActionResult | undefined> {
    switch (action.type) {
      case 'upload': {
        const adapter = this.app.vault.adapter;
        // Check the size before reading/hashing: an oversized file cannot be
        // uploaded in one request, and upload sessions are not supported here.
        try {
          const stat = await adapter.stat(action.localPath);
          if (stat) checkSingleRequestSize(action.localPath, stat.size);
        } catch (error) {
          if (error instanceof LargeFileError) throw error;
          // Some adapters have no stat(); readLocal below still sees the real size.
        }
        const current = await this.readLocal(action.localPath);
        if (current.hash !== action.hash) throw new SkipAction();
        checkSingleRequestSize(action.localPath, current.data.byteLength);
        const remotePath = toRemotePath(action.localPath, this.config.remoteRoot);
        let uploaded: any;
        try {
          uploaded = await client.upload(
            remotePath,
            current.data,
            action.expectedRev,
            action.mtime,
            current.hash,
          );
        } catch (error) {
          if (!(error instanceof DropboxError && error.conflict)) throw error;
          // Our cached view missed an existing file. Ask Dropbox what is really there.
          const actual = await client.getMetadata(remotePath, this.config.remoteRoot);
          if (!actual) throw error;
          const decision = resolveUploadConflict(
            { path: action.localPath, hash: current.hash, mtime: action.mtime },
            actual,
          );
          if (decision === 'remote') throw new RemoteWinsError(actual);
          if (decision === 'adopt') {
            // Same bytes already in Dropbox; record the real rev instead of failing.
            return {
              rev: actual.rev,
              localSize: current.data.byteLength,
              remotePath: actual.remotePath,
            };
          }
          uploaded = await client.upload(
            actual.remotePath,
            current.data,
            actual.rev,
            action.mtime,
            current.hash,
          );
        }
        return {
          rev: String(uploaded?.rev ?? ''),
          localSize: current.data.byteLength,
          remotePath: String(uploaded?.path_lower ?? remotePath),
        };
      }
      case 'download': {
        const { data, meta } = await client.download(action.remote.remotePath);
        const size = Number(meta?.size ?? data.byteLength);
        checkSingleRequestSize(action.remote.path, size);
        checkSingleRequestSize(action.remote.path, data.byteLength);
        const hash = await contentHash(data);
        if (action.remote.hash && hash !== action.remote.hash) {
          throw new Error(`Downloaded content is corrupt: ${action.remote.path}`);
        }
        const localPath = this.state.files[action.key]?.localPath ?? action.remote.path;
        // Re-check the local side now that the bytes are here: the user may have
        // edited, deleted, or created this file while the download was in flight.
        // Skipping is always safe; the next sync re-plans from fresh hashes.
        const currentHash = await this.localHashOrNull(localPath);
        if (checkDownloadTarget(action.localHash, currentHash) !== 'ok') {
          throw new SkipAction();
        }
        await this.writeLocal(localPath, data, hash, action.remote.modified);
        return { localSize: data.byteLength, remotePath: action.remote.remotePath };
      }
      case 'deleteRemote': {
        try {
          await client.delete(action.remotePath, action.rev);
        } catch (error) {
          if (!(error instanceof DropboxError && error.conflict)) throw error;
          // Another device changed this file; re-check before deleting anything.
          const actual = await client.getMetadata(action.remotePath, this.config.remoteRoot);
          if (!actual) return undefined; // already gone
          // Use the same threshold the planner used, not Date.now(): an unknown
          // deletion time must not beat a remote edit made while we were offline.
          const earlierThan = action.knownDeleteTime ?? action.lastSyncedModified;
          if (actual.modified > earlierThan) throw new RemoteWinsError(actual);
          await client.delete(actual.remotePath, actual.rev);
        }
        return undefined;
      }
      case 'deleteLocal': {
        const current = await this.readLocal(action.localPath);
        if (current.hash !== action.hash) throw new SkipAction();
        await this.app.vault.adapter.remove(action.localPath);
        return undefined;
      }
      case 'tombstone':
        return undefined;
    }
  }

  private applyAction(action: Action, result?: ActionResult): void {
    delete this.state.pendingDeletes[action.key];
    delete this.state.dirty[action.key];
    const now = Date.now();

    switch (action.type) {
      case 'upload':
        this.state.files[action.key] = {
          hash: action.hash,
          rev: result?.rev ?? '',
          modified: action.mtime,
          localPath: action.localPath,
          remotePath: result?.remotePath,
          localMtime: action.mtime,
          localSize: result?.localSize,
          deleted: false,
        };
        break;
      case 'download':
        this.state.files[action.key] = {
          hash: action.remote.hash,
          rev: action.remote.rev,
          modified: action.remote.modified,
          localPath: this.state.files[action.key]?.localPath ?? action.remote.path,
          remotePath: result?.remotePath ?? action.remote.remotePath,
          localMtime: action.remote.modified,
          localSize: result?.localSize,
          deleted: false,
        };
        break;
      case 'deleteRemote':
      case 'deleteLocal': {
        const prev = this.state.files[action.key];
        this.state.files[action.key] = {
          hash: prev?.hash ?? '',
          rev: null,
          modified: prev?.modified ?? now,
          localPath: prev?.localPath ?? action.key,
          deleted: true,
          deletedAt: prev?.deletedAt ?? now,
        };
        break;
      }
      case 'tombstone':
        this.state.files[action.key] = {
          ...action.prev,
          rev: null,
          deleted: true,
          deletedAt: action.prev.deletedAt ?? now,
        };
        break;
    }
  }

  /** Reconstruct the known remote side from state; deltas then patch only changed entries. */
  private remoteFromState(): Map<string, RemoteFile> {
    const remote = new Map<string, RemoteFile>();
    for (const [key, record] of Object.entries(this.state.files)) {
      if (record.deleted || !record.rev) continue;
      remote.set(key, {
        remotePath: record.remotePath ?? toRemotePath(record.localPath, this.config.remoteRoot),
        path: record.localPath,
        rev: record.rev,
        hash: record.hash,
        modified: record.modified,
      });
    }
    return remote;
  }

  /** Drop remote files that the current ignore rules say must stay local. */
  private visibleRemote(remote: Map<string, RemoteFile>): Map<string, RemoteFile> {
    const visible = new Map<string, RemoteFile>();
    for (const [key, file] of remote) {
      if (!this.ignored(file.path)) visible.set(key, file);
    }
    return visible;
  }

  /** `injectedClient` lets adapter tests drive a whole sync without HTTP. */
  private async runSync(manual: boolean, injectedClient?: DropboxClient): Promise<void> {
    if (!this.config.token) {
      // Always leave a visible trace: mobile users may not see a transient Notice
      // and repeated auto syncs must not silently do nothing forever.
      this.setStatus('error', 'add a Dropbox token in settings');
      if (manual || !this.authWarned) {
        this.notify('BetterSync: add your Dropbox access token in settings.', true);
        this.authWarned = true;
      }
      return;
    }

    this.running = true;
    this.setStatus('syncing', 'starting…');
    const client = injectedClient ?? new DropboxClient(this.config.token);
    const root = this.config.remoteRoot;
    const now = Date.now();

    try {
      if (this.ensuredRoot !== root) {
        await client.ensureFolder(root);
        this.ensuredRoot = root;
      }
      this.setStatus('syncing', 'checking files…');
      const local = await this.scanLocal();

      let remote = this.visibleRemote(this.remoteFromState());
      let nextCursor = this.state.cursor ?? '';
      let nextFullList = this.state.lastFullList ?? 0;
      const fullListDue =
        !nextCursor ||
        this.state.cursorRoot !== root ||
        now - nextFullList > 30 * 60 * 1000;

      if (fullListDue) {
        this.setStatus('syncing', 'listing remote…');
        const previousRoot = this.state.cursorRoot ?? '';
        const hasTracked = Object.values(this.state.files).some((record) => !record.deleted);
        if (previousRoot && previousRoot !== root && hasTracked) {
          throw new Error(
            `Remote folder changed from "${previousRoot}" to "${root}". ` +
              'Run "BetterSync: Reset sync state" before syncing to a different folder.',
          );
        }
        const full = await client.listFolder(root);
        const visible = this.visibleRemote(full.files);
        // An accidentally wiped (or wrong) remote folder would otherwise look like
        // "every file was deleted remotely" and delete the whole local vault.
        if (visible.size === 0) {
          const wouldDelete = Object.entries(this.state.files).filter(
            ([key, record]) => !record.deleted && local.has(key),
          ).length;
          if (wouldDelete > 0) {
            throw new Error(
              `Dropbox folder "${root}" is empty but ${wouldDelete} synced file(s) still exist locally. ` +
                'Refusing to delete them. Run "BetterSync: Reset sync state" if you really wiped Dropbox.',
            );
          }
        }
        remote = visible;
        nextCursor = full.cursor;
        nextFullList = now;
      } else {
        this.setStatus('syncing', 'checking remote…');
        try {
          const delta = await client.listChanges(nextCursor, root);
          for (const [key, file] of delta.files) remote.set(key, file);
          for (const key of delta.deleted) remote.delete(key);
          remote = this.visibleRemote(remote);
          nextCursor = delta.cursor;
        } catch (error) {
          if (!isCursorReset(error)) throw error;
          this.state.cursor = '';
          const full = await client.listFolder(root);
          remote = this.visibleRemote(full.files);
          nextCursor = full.cursor;
          nextFullList = now;
        }
      }

      if (await this.processMoves(client, local, remote)) {
        const full = await client.listFolder(root);
        remote = this.visibleRemote(full.files);
        nextCursor = full.cursor;
        nextFullList = Date.now();
      }

      const actions = planSync(local, remote, this.state);
      this.setStatus(
        'syncing',
        actions.length ? `${actions.length} change${actions.length === 1 ? '' : 's'}` : 'up to date',
      );

      // Any action we could not apply makes the delta cursor unsafe to keep:
      // the file stays dirty and must be re-planned from a full listing.
      let incomplete = false;
      // Only a concurrent local change is worth an automatic short retry;
      // permanently rejected files would loop forever otherwise.
      let retrySoon = false;
      const failedFiles: string[] = [];
      const largeFiles: string[] = [];
      const recordFailure = (error: unknown, key: string): void => {
        failedFiles.push(key);
        console.error(`BetterSync: failed to sync ${key}`, error);
        incomplete = true;
      };
      const recordLargeFile = (error: LargeFileError): void => {
        largeFiles.push(error.path);
        console.warn(error.message);
        incomplete = true;
      };
      const mustAbort = (error: unknown): boolean =>
        error instanceof DropboxError && (error.auth || error.conflict);
      /** Deliberate skips are not failed files, but they still invalidate the view. */
      const handleSkip = (error: unknown, download: boolean): boolean => {
        if (error instanceof SkipAction) {
          incomplete = true;
          // A skipped download consumed a remote delta it did not apply.
          if (download) retrySoon = true;
          return true;
        }
        if (error instanceof LargeFileError) {
          recordLargeFile(error);
          return true;
        }
        return false;
      };

      for (let index = 0; index < actions.length; index++) {
        const action = actions[index];
        this.setProgress(index, actions.length, action.key);
        try {
          const result = await this.executeAction(client, action);
          this.applyAction(action, result);
          await this.persistState();
        } catch (error) {
          if (handleSkip(error, action.type === 'download')) continue;
          if (error instanceof RemoteWinsError) {
            // The file already in Dropbox is newer: keep it locally too, but
            // only if the local file still matches what we planned around.
            const download: Action = {
              type: 'download',
              key: action.key,
              remote: error.remote,
              localHash: action.type === 'upload' ? action.hash : null,
            };
            try {
              const result = await this.executeAction(client, download);
              this.applyAction(download, result);
              await this.persistState();
            } catch (retry) {
              if (handleSkip(retry, true)) continue;
              // Auth/409 errors keep their whole-run handling below.
              if (mustAbort(retry)) throw retry;
              recordFailure(retry, action.key);
            }
            continue;
          }
          // Auth failures and conflicts keep their existing whole-run behaviour.
          if (mustAbort(error)) throw error;
          recordFailure(error, action.key);
        } finally {
          this.setProgress(index + 1, actions.length, actions[index + 1]?.key ?? '');
        }
      }

      if (incomplete) {
        // Do not keep a cursor that skips over changes we refused to apply.
        this.state.cursor = '';
        this.state.lastFullList = 0;
      } else {
        // Only advance the cursor after every action succeeded, so a retry sees the same delta.
        this.state.cursor = nextCursor;
        this.state.lastFullList = nextFullList;
      }
      this.state.cursorRoot = root;
      this.state.lastSyncAt = Date.now();
      this.lastSyncAt = this.state.lastSyncAt;
      pruneTombstones(this.state);
      await this.persistState();

      const details: string[] = [];
      if (failedFiles.length) {
        const plural = failedFiles.length === 1 ? '' : 's';
        details.push(`${failedFiles.length} file${plural} failed (see console)`);
      }
      if (largeFiles.length) {
        const plural = largeFiles.length === 1 ? '' : 's';
        details.push(`${largeFiles.length} file${plural} over 150 MB skipped (see console)`);
      }
      if (retrySoon && !details.length) details.push('a file changed during sync; retrying');
      this.setStatus(failedFiles.length ? 'error' : 'idle', details.join(' · '));
      if (details.length) this.notify(`BetterSync: ${details.join(' · ')}.`, true);
      if (retrySoon) {
        this.scheduleSync(1500);
        if (manual && !failedFiles.length && !largeFiles.length) {
          this.notify(
            'BetterSync: a file changed while it was downloading and was left untouched. Retrying.',
            true,
          );
        }
      } else if (manual && !details.length) {
        this.notify(`BetterSync: synced ${actions.length} change(s).`, true);
      }
    } catch (error) {
      console.error('BetterSync sync failed', error);
      const message = error instanceof Error ? error.message : String(error);
      const short = message.length > 60 ? message.slice(0, 60) + '…' : message;
      this.setStatus('error', short);
      if (error instanceof DropboxError && error.status === 401) {
        this.notify('BetterSync: token is invalid or expired. Generate a new one in the Dropbox App Console.', true);
      } else if (error instanceof DropboxError && error.status === 403) {
        this.notify('BetterSync: token lacks permission. Check app permissions, then regenerate the token.', true);
      } else if (error instanceof DropboxError && error.conflict) {
        this.notify('BetterSync: remote changed unexpectedly. Refreshing the file list and retrying.', true);
      } else {
        // Auto sync failures must be visible too; otherwise mobile users just see
        // a status bar that never changes and have no idea why.
        this.notify(`BetterSync sync failed: ${message}`, true);
      }
      if (error instanceof DropboxError && error.conflict) {
        // The cached remote view missed a file. Force a full listing before retrying.
        this.invalidateRemoteView();
        await sleep(1500);
        this.setStatus('queued', 'retrying…');
        this.enqueueSync(false);
      }
    } finally {
      this.running = false;
      if (this.statusMode === 'syncing') this.setStatus('idle');
    }
  }
}

class BetterSyncSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: BetterSyncPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'BetterSync (Dropbox)' });

    new Setting(containerEl)
      .setName('Sync now')
      .setDesc('Start a sync immediately. Handy on mobile, where the command palette is less convenient.')
      .addButton((button) => {
        button.setButtonText('Sync now').onClick(() => this.plugin.enqueueSync(true));
      });

    new Setting(containerEl)
      .setName('Dropbox access token')
      .setDesc('Token from a Dropbox app with App Folder access. The token stays in this vault.')
      .addText((text) => {
        text.inputEl.type = 'password';
        text.setPlaceholder('sl.…')
          .setValue(this.plugin.config.token)
          .onChange(async (value) => {
            this.plugin.config.token = value.trim();
            this.plugin.authWarned = false;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName('Check connection')
      .setDesc('Verifies the token and required permissions with Dropbox.')
      .addButton((button) => {
        button.setButtonText('Test token').onClick(() => void this.plugin.testToken());
      });

    new Setting(containerEl)
      .setName('Remote folder')
      .setDesc('Folder inside the Dropbox app folder that holds this vault. Use a different folder per vault.')
      .addText((text) => {
        text.setPlaceholder('/bettersync')
          .setValue(this.plugin.config.remoteRoot)
          .onChange(async (value) => {
            this.plugin.config.remoteRoot = value.trim();
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName('Auto sync')
      .setDesc('Sync shortly after startup and ~1 second after each local change.')
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.config.autoSync).onChange(async (value) => {
          this.plugin.config.autoSync = value;
          await this.plugin.saveSettings();
          if (value) this.plugin.enqueueSync(false);
        });
      });

    new Setting(containerEl)
      .setName('Sync Obsidian config')
      .setDesc(
        'Also sync the .obsidian/ folder: settings, themes, snippets and other plugins. ' +
          "BetterSync's own folder (token and state) is always excluded. Other plugins' data.json may contain API keys.",
      )
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.config.syncConfig).onChange(async (value) => {
          this.plugin.config.syncConfig = value;
          await this.plugin.saveSettings();
          this.plugin.requestFullSync();
        });
      });

    new Setting(containerEl)
      .setName('Config exclusions')
      .setDesc(
        'One vault-relative path per line. Files or folders under .obsidian/ that stay local. ' +
          'Device-specific workspace files and the plugin folder are excluded by default.',
      )
      .addTextArea((area) => {
        area.inputEl.rows = 5;
        area
          .setPlaceholder('.obsidian/workspace.json')
          .setValue(this.plugin.config.configExcludes.join('\n'))
          .onChange(async (value) => {
            this.plugin.config.configExcludes = value
              .split(/\r?\n/)
              .map((line) => cleanRelPath(line.trim()).replace(/\/+$/, ''))
              .filter(Boolean);
            await this.plugin.saveSettings();
          });
        // A full listing is needed when previously excluded files become visible.
        area.inputEl.addEventListener('change', () => this.plugin.requestFullSync());
      })
      .addButton((button) => {
        button.setButtonText('Apply & sync').onClick(() => this.plugin.requestFullSync());
      });
  }
}
