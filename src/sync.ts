import type { Action, LocalFile, RemoteFile, StateRecord, SyncState } from './types';

function uploadAction(
  key: string,
  local: LocalFile,
  remote: RemoteFile | undefined,
): Action {
  return {
    type: 'upload',
    key,
    localPath: local.path,
    expectedRev: remote?.rev ?? null,
    hash: local.hash,
    mtime: local.mtime,
  };
}

/**
 * Decide every per-file operation from three sources of truth:
 * what is on disk, what is in Dropbox, and what we last synced.
 *
 * A file is only "changed" relative to the last synced state. If both sides
 * changed, the newer timestamp wins; timestamps travel with the file because
 * uploads set Dropbox client_modified to the local mtime and downloads use
 * that same value as the local mtime.
 */
export function planSync(
  local: Map<string, LocalFile>,
  remote: Map<string, RemoteFile>,
  state: SyncState,
): Action[] {
  const actions: Action[] = [];
  const keys = new Set([
    ...local.keys(),
    ...remote.keys(),
    ...Object.keys(state.files),
  ]);

  for (const key of keys) {
    const localFile = local.get(key);
    const remoteFile = remote.get(key);
    const prev: StateRecord | undefined = state.files[key];
    const deletedAt = state.pendingDeletes[key];

    if (localFile && remoteFile) {
      const localChanged = !prev || prev.deleted || localFile.hash !== prev.hash;
      const remoteChanged = !prev || prev.deleted || remoteFile.rev !== prev.rev;

      if (!localChanged && !remoteChanged) continue;
      if (localChanged && !remoteChanged) {
        actions.push(uploadAction(key, localFile, remoteFile));
      } else if (remoteChanged && !localChanged) {
        actions.push({ type: 'download', key, remote: remoteFile, localHash: localFile.hash });
      } else if (remoteFile.modified >= localFile.mtime) {
        // Tie goes to the remote side for deterministic behavior.
        actions.push({ type: 'download', key, remote: remoteFile, localHash: localFile.hash });
      } else {
        actions.push(uploadAction(key, localFile, remoteFile));
      }
      continue;
    }

    if (localFile && !remoteFile) {
      if (!prev || prev.deleted) {
        actions.push(uploadAction(key, localFile, undefined));
      } else if (prev.rev !== null) {
        // The file used to be in Dropbox but is gone now.
        if (localFile.hash !== prev.hash) {
          // Local edit beats a remote deletion (Dropbox exposes no deletion time).
          actions.push(uploadAction(key, localFile, undefined));
        } else {
          actions.push({
            type: 'deleteLocal',
            key,
            localPath: localFile.path,
            hash: localFile.hash,
          });
        }
      } else if (localFile.hash !== prev.hash) {
        actions.push(uploadAction(key, localFile, undefined));
      }
      continue;
    }

    if (!localFile && remoteFile) {
      if (!prev || prev.deleted) {
        actions.push({ type: 'download', key, remote: remoteFile, localHash: null });
      } else if (prev.hash === remoteFile.hash && prev.rev === remoteFile.rev) {
        actions.push({
          type: 'deleteRemote',
          key,
          remotePath: remoteFile.remotePath,
          rev: remoteFile.rev,
          knownDeleteTime: deletedAt ?? prev.deletedAt ?? null,
          lastSyncedModified: prev.modified,
        });
      } else {
        const knownDeleteTime = deletedAt ?? prev.deletedAt;
        // With Obsidian closed there is no deletion timestamp. Compare the remote
        // edit against the last synced remote time instead: if it changed since
        // we last saw it, it is a newer edit and must not be deleted.
        const earlierThan = knownDeleteTime ?? prev.modified;
        if (remoteFile.modified > earlierThan) {
          actions.push({ type: 'download', key, remote: remoteFile, localHash: null });
        } else {
          actions.push({
            type: 'deleteRemote',
            key,
            remotePath: remoteFile.remotePath,
            rev: remoteFile.rev,
            knownDeleteTime: knownDeleteTime ?? null,
            lastSyncedModified: prev.modified,
          });
        }
      }
      continue;
    }

    // Gone from both sides: remember the deletion so it cannot come back.
    if (prev && !prev.deleted) {
      actions.push({ type: 'tombstone', key, prev });
    }
  }

  return actions;
}

/**
 * A 409 on upload means our cached remote view was wrong: the path already
 * exists in Dropbox (case-only/Unicode-equivalent names and stale cursors both
 * cause this). Ask Dropbox for the real file, then decide what is safe.
 */
export function resolveUploadConflict(
  local: LocalFile,
  actual: RemoteFile,
): 'adopt' | 'remote' | 'retry' {
  // Identical content: no data would be lost, just record the real rev.
  if (actual.hash && actual.hash === local.hash) return 'adopt';
  // The other device changed this file more recently; keep its version.
  if (actual.modified > local.mtime) return 'remote';
  // Our version is newer; overwrite it using the real rev.
  return 'retry';
}

export type DownloadTargetState = 'ok' | 'changed' | 'created' | 'deleted';

/**
 * Compare the local file as it is now with what planSync saw when it scheduled
 * the download. Anything but 'ok' means the local side moved while the bytes
 * were in flight, so applying the download would discard that change.
 */
export function checkDownloadTarget(
  plannedHash: string | null,
  currentHash: string | null,
): DownloadTargetState {
  if (plannedHash === currentHash) return 'ok';
  if (plannedHash === null) return 'created';
  if (currentHash === null) return 'deleted';
  return 'changed';
}

export function pruneTombstones(state: SyncState, now = Date.now()): void {
  const maxAge = 180 * 24 * 60 * 60 * 1000;
  for (const [key, record] of Object.entries(state.files)) {
    if (record.deleted && record.deletedAt && now - record.deletedAt > maxAge) {
      delete state.files[key];
      delete state.pendingDeletes[key];
    }
  }
}
