# Obsync (Dropbox)

A minimal Obsidian plugin that keeps one vault in sync with a Dropbox folder. It is deliberately small: one sync engine, one settings tab, one command.

## What it does

- **Bidirectional**: local edits go up, remote edits come down.
- **Last change wins**: if both sides changed, the newer modification time wins. The timestamp travels with the file (uploads set Dropbox `client_modified` to the local file mtime; downloads restore that mtime locally), so the same comparison works on every device.
- **Auto sync**: 5 seconds after Obsidian finishes loading, and ~1 second after any local create/modify/delete/rename.
- **Fast after the first run**: unchanged local files are not re-read or re-hashed (mtime + size are cached), and remote changes are fetched with a Dropbox cursor instead of listing the whole folder each time. A full reconciliation runs once at startup/first sync, after a cursor reset, and every 30 minutes.
- **Visible state**: the ribbon icon spins during sync, and a status-bar item shows queued / syncing / idle with the last successful sync time, or the error.
- **Robust by construction**:
  - Every file is tracked with a Dropbox rev, a content hash, and a tombstone flag in an atomically written local state file (with a backup).
  - Uploads use `mode: update` with the last known rev; deletes use `parent_rev`. A conflict never aborts the sync: the plugin asks Dropbox for the real file, then adopts its rev if the bytes match, keeps the newer version if the remote is newer, or retries the upload/delete with the correct rev. It also invalidates the cached listing so the next sync is a full one.
  - Downloads are verified against Dropbox's `content_hash`; local writes go to a temp file and are verified before being renamed into place.
  - Renames are sent as atomic Dropbox moves, so a moved file does not end up in both folders.
  - Deletions are recorded as tombstones, so a deleted file is not resurrected by a later sync.
  - Transient network/5xx/429 errors are retried with backoff. Sync runs are serialized.

## Setup

1. In Dropbox, create an app: **App Console → Create app → Scoped access → App Folder**. Name it anything (e.g. `obsync`).
2. Generate an access token and copy it.
3. Build and install:
   ```sh
   cd ~/Projects/obsync
   npm install
   npm run build
   mkdir -p <your-vault>/.obsidian/plugins/obsync
   cp main.js manifest.json styles.css <your-vault>/.obsidian/plugins/obsync/
   ```
4. Enable **Obsync (Dropbox)** in Obsidian's Community plugins settings.
5. Paste the token into the plugin settings. Set **Remote folder** to the same value on every device (default `/obsync`). Use a different folder for different vaults.

The token and sync state stay in `.obsidian/plugins/obsync/` inside the vault; that folder is never synced.

## Usage

- Automatic: edit notes normally. A sync starts shortly after each change.
- Manual: click the sync icon in the left ribbon, or run **Obsync: Sync now** from the command palette.
- Watch the ribbon icon (spins while syncing) and the status bar (`Obsync: idle · last 12s ago`, `syncing 2 changes`, `error …`).
- If a token error appears, run **Obsync: Test Dropbox token** from the command palette (or the button in settings) to see the exact Dropbox error and which call failed.

## Notes / limits

- All devices should have roughly correct clocks; last-write-wins compares timestamps.
- The plugin ignores `.obsidian/`, `.trash/`, `.git/`, and common OS junk files. Empty folders are not synced.
- **Clearing the Dropbox folder is a remote deletion.** If sync state still remembers those files, they are deleted locally too. To test from a clean remote, run **Obsync: Reset sync state** (or delete `state.json` in `.obsidian/plugins/obsync/`) before wiping Dropbox. As a safety net, the plugin refuses to sync when the remote folder is completely empty but tracked files still exist locally.
- Files are read fully into memory, so very large attachments (hundreds of MB) are not ideal.
- Dropbox does not expose a deletion timestamp, so a local edit always beats a remote deletion. Remote edits vs. local deletions use the locally recorded deletion time.

## Development

```sh
npm run build   # typecheck + bundle main.js
npm test        # sync decision and hash tests
npm run dev     # watch build
```
