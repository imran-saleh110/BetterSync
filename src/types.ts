export interface BetterSyncSettings {
  token: string;
  remoteRoot: string;
  autoSync: boolean;
  /** Sync Obsidian's own config folder (`.obsidian/`) as well as vault files. */
  syncConfig: boolean;
  /** Vault-relative paths (files or folders) inside `.obsidian/` that stay local. */
  configExcludes: string[];
}

export interface LocalFile {
  /** Vault-relative path with original casing. */
  path: string;
  /** Dropbox-compatible content hash. */
  hash: string;
  /** Modification time of this content version (ms). */
  mtime: number;
}

export interface RemoteFile {
  /** Dropbox path (lowercase, starts with /). */
  remotePath: string;
  /** Vault-relative path with original casing. */
  path: string;
  rev: string;
  hash: string;
  /** client_modified from Dropbox (ms). */
  modified: number;
}

export interface StateRecord {
  hash: string;
  rev: string | null;
  modified: number;
  localPath: string;
  remotePath?: string;
  /** mtime/size of the last synced local content; lets us skip re-hashing. */
  localMtime?: number;
  localSize?: number;
  deleted?: boolean;
  deletedAt?: number;
}

export interface PendingMove {
  from: string;
  to: string;
}

export interface SyncState {
  version: number;
  files: Record<string, StateRecord>;
  pendingMoves: PendingMove[];
  pendingDeletes: Record<string, number>;
  /** Local paths changed since the last successful sync. */
  dirty: Record<string, number>;
  /** Dropbox list_folder cursor and the root it belongs to. */
  cursor?: string | null;
  cursorRoot?: string;
  lastFullList?: number;
  lastSyncAt?: number;
}

export type Action =
  | {
      type: 'upload';
      key: string;
      localPath: string;
      expectedRev: string | null;
      hash: string;
      mtime: number;
    }
  | {
      type: 'download';
      key: string;
      remote: RemoteFile;
      /** Local hash when the download was planned; null if the file did not exist. */
      localHash: string | null;
    }
  | {
      type: 'deleteRemote';
      key: string;
      remotePath: string;
      rev: string;
      /** Known deletion timestamp, or null when Obsidian was closed at delete time. */
      knownDeleteTime: number | null;
      /** Remote modified time at the last sync; used when the delete time is unknown. */
      lastSyncedModified: number;
    }
  | { type: 'deleteLocal'; key: string; localPath: string; hash: string }
  | { type: 'tombstone'; key: string; prev: StateRecord };

export function emptyState(): SyncState {
  return {
    version: 1,
    files: {},
    pendingMoves: [],
    pendingDeletes: {},
    dirty: {},
    cursor: null,
    cursorRoot: '',
  };
}
