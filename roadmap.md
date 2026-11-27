# BetterSync Roadmap

Working list of what still needs to be fixed, ordered by importance.

**Current verdict:** the sync engine is sound for simple single-device use, but it is
not yet safe enough to be the only copy of a vault. Byte-level corruption is unlikely
(content is hash-verified both ways). The remaining risks are logical: overwriting a
newer local edit, deleting a newer remote edit, and resurrecting/duplicating files in
a few edge cases.

Priority legend:

- **P0** — data safety or availability. Fix before relying on the plugin daily.
- **P1** — correctness / duplicate prevention. Fix before calling it production-ready.
- **P2** — performance, resilience, and operational polish.
- **P3** — optional features / nice-to-have.

---

## Already done

These were fixed during the initial audit and are the baseline for the rest of the roadmap.

- [x] `persistState()` no longer renames over an existing `state.json` (the
      `Destination file already exists!` crash).
- [x] Backup copy is refreshed correctly (`COPYFILE_EXCL` workaround).
- [x] `writeLocal()` overwrite handling no longer removes the destination on an
      unrelated rename error.
- [x] Folder create/delete events no longer pollute `dirty` / `pendingDeletes`.
- [x] Uploads store Dropbox's `path_lower` instead of a locally computed path.
- [x] Guard against syncing when the remote folder is completely empty but tracked
      local files still exist.
- [x] Guard against changing `remoteRoot` without resetting state.
- [x] `BetterSync: Reset sync state` command.
- [x] `.obsidian/` config sync (toggle, per-path exclusions, own plugin folder and
      `workspace.json`/cache excluded by default).
- [x] **P0 #2 — local replacements are crash-safe and their vault events are
      suppressed.** Writes go through a backup file, plugin-generated delete/modify
      events are ignored, and leftover `.bettersync-tmp` files are recovered at startup.
- [x] **P0 #3 — an unknown local deletion time no longer beats a newer remote
      edit.** `deleteRemote` actions carry both a known deletion timestamp and the
      last synced remote time; the planner and the execution-time conflict check use
      the same threshold.
- [x] **P0 #4 — a bad file no longer wedges the sync.** Per-action errors are
      isolated and reported, the cursor is invalidated so failures are re-planned,
      and files over Dropbox's 150 MB single-request limit are skipped with a
      visible warning instead of blocking later files.
- [x] 38 unit/adapter tests covering `planSync`, `util`, ignore rules, download
      safety, crash recovery, deletion-time decisions and per-file failure
      isolation pass; `npm run build` passes.
- [x] **P0 #1 — downloads no longer overwrite a concurrent local edit, delete, or
      create.** Each download remembers the local hash it was planned against,
      re-hashes the file right before writing, and skips (forcing a full re-list on
      the next run) when the local side moved.

---

## P0 — Data safety and availability

### 1. Do not let a download overwrite a concurrent local edit or delete

> **Status: done (2026-11-27).** `planSync` now records `localHash` on every
> download; `executeAction('download')` re-reads the local file after the bytes
> arrive and throws `SkipAction` if the hash differs, the file was deleted, or a
> file appeared where there was none. A skipped download clears the Dropbox cursor
> so the next run re-lists, and schedules a retry. Covered by unit tests plus four
> fake-adapter tests in `test/download.test.mjs`; the fuller adapter harness remains
> part of P2 #12.

**Why:** `executeAction('download')` (`src/main.ts`, case `'download'`) writes the
remote file without re-checking what happened locally since `planSync` ran. Upload
and `deleteLocal` both verify the current hash; download does not. If the user edits
a note (or deletes it) while a download is in flight, the edit can be overwritten or
the file can be resurrected. The window is the full download time, so it is real for
large files and slow connections.

**Fix:**
- Before writing, read the current local file and compare its hash with the last
  synced hash (`state.files[key]?.hash`).
- If the local file changed or disappeared (and there is a pending delete), throw
  `SkipAction` and let the next sync re-plan.
- If the local file did not exist at plan time but exists now, skip and re-plan
  (treat it as a conflict).
- Add a unit/integration test with a fake adapter: plan a download, mutate the local
  file, execute, assert the local file is untouched and no state was applied.

**Done when:** editing or deleting a file during a download never loses the local
change, and a skipped download is retried by the next sync.

---

### 2. Make the local file replacement crash-safe and event-safe

> **Status: done (2026-11-27).** `writeLocal()` now writes `path.new.bettersync-tmp`,
> moves the original to `path.old.bettersync-tmp` (instead of deleting it), renames the
> temp into place, verifies, and removes the backup. On failure the original is
> restored. `suppressWrite()` / `isSuppressed()` keep the plugin's own watcher
> events from becoming `dirty` / `pendingDeletes` entries (10 s window; content is
> still re-hashed by `scanLocal`, so real edits are never hidden).
> `recoverInterruptedWrites()` runs on startup: a live file makes temps stale and
> they are removed; a missing file is restored from a verified backup, while a bare
> `.new.` temp is discarded rather than trusted. Covered by five adapter tests.

**Why:** `writeLocal()` removes the existing destination before renaming the verified
temp file. That fires a vault `delete`, which records `pendingDeletes[key]`. If the
sync crashes or the rename fails between remove and rename, the next sync can treat
the file as locally deleted and delete the **remote** copy. It also leaves stale
`dirty` entries that force re-hashing forever.

**Fix:**
- Suppress plugin event handling while the plugin is writing its own files (e.g. a
  `writing: Set<string>` checked by `onLocalChange` / `onDelete` / `onRename`).
- Replace in this order: write temp → verify → rename destination to a temp backup →
  rename new file into place → remove backup. On failure, restore the backup.
- Add a startup recovery pass for leftover `.bettersync-tmp` files: if the base file is
  missing, restore the newest valid copy instead of letting the next sync delete the
  remote file.
- Test: simulate a failure between the two renames and assert the original file (or
  backup) survives and no `pendingDeletes` entry is left behind.

**Done when:** a crash or failed rename during a download cannot cause a remote
delete or a missing local file.

---

### 3. Handle "local deletion time unknown" without deleting a newer remote edit

> **Status: done (2026-11-27).** When there is no `pendingDeletes` / `deletedAt`
> entry, `planSync` compares `remoteFile.modified` with `prev.modified` instead of
> `Date.now()`, so a remote edit made while Obsidian was closed wins and is
> downloaded rather than deleted. Exact timestamps still take precedence. The
> planner passes `knownDeleteTime` and `lastSyncedModified` on every `deleteRemote`
> action, and the 409-conflict path in `executeAction` uses the same threshold
> instead of inventing `Date.now()`. Covered by four planner tests and two
> adapter-level execution tests.

**Why:** in `planSync` (`src/sync.ts`), when there is no `pendingDeletes` entry and no
`deletedAt`, `localDeleteTime` becomes `now`. A file deleted while Obsidian was closed
therefore beats any remote edit made since the last sync, and that edit is deleted.
Confirmed by simulation.

**Fix:**
- If the deletion time is unknown, compare `remoteFile.modified` with the last synced
  `prev.modified`.
- If the remote changed since the last sync, prefer `download` (keep the edit) rather
  than `deleteRemote`.
- If the remote did not change, delete as today.
- Keep the existing exact-timestamp behaviour when `pendingDeletes` / `deletedAt` is
  available.
- Add tests for: delete-while-open before/after remote edit, and delete-while-closed
  with/without a remote edit.

**Done when:** an unknown deletion time can never silently discard a newer remote
edit.

---

### 4. Isolate per-file failures so one bad file cannot wedge the whole sync

> **Status: done (2026-11-27).** `runSync()` now catches each action's errors
> (except auth failures and 409 conflicts, which keep their whole-run handling),
> logs and counts them, and continues with the remaining actions. Any unapplied
> action clears the Dropbox cursor / `lastFullList`, so the next run re-lists
> and re-plans the failed file from scratch. The status bar and a notice show
> `N files failed (see console)`. Uploads and downloads over Dropbox's 150 MB
> single-request limit are skipped with an explicit warning (path and size in
> the console) instead of wedging the run. Covered by four adapter-level tests
> in `test/isolation.test.mjs`.

**Why:** the action loop rethrows any non-conflict error and only advances the cursor
after every action succeeds. A permanently rejected file — most importantly **any file
over 150 MB**, which `files/upload` cannot accept — blocks every file after it on every
run. Invalid Dropbox names and a `client_modified` in the future have the same effect.

**Fix:**
- Catch per-action errors (other than auth failures), record them, and continue with
  the remaining actions.
- On any failure, force a full remote listing next run (or do not advance the cursor),
  so remote changes are not missed.
- Surface failed files in the status bar / a notice, e.g. `2 files failed (see console)`.
- For files above Dropbox's single-request limit, either implement upload sessions or
  skip them with an explicit warning instead of failing the run.
- Test: one action throws 400; later actions still execute; the failed file is
  retried next run.

**Done when:** one bad file does not stop other files from syncing, and the failure is
visible to the user.

---

### 5. Detect state loss and prevent mass re-upload / resurrection

**Why:** all anti-resurrection and move knowledge lives in the per-device
`state.json`. If it is lost (clean reinstall, mobile app data cleared, corrupted
beyond the backup), every local file is treated as new: files deleted remotely are
re-uploaded, and files moved remotely can appear at both the old and new paths. This
is the easiest way to reproduce the old plugin's symptoms.

**Fix:**
- Store a vault/device identity in state and in the remote folder (e.g. a small
  `.bettersync-id` file) so a fresh state can detect "this remote belongs to a vault I
  have synced before".
- On a fresh/empty state with a non-empty remote, require an explicit choice:
  "Adopt remote" (download/merge) or "Upload local" (re-upload everything), instead of
  silently uploading.
- Keep the state backup and consider a second backup generation.
- Document that deleting `state.json` is a destructive reset.
- Test: empty state + non-empty remote does not silently upload every local file.

**Done when:** losing local state cannot silently resurrect deleted files or create
duplicates without user confirmation.

---

### 6. Guard against partial remote wipes

**Why:** the current guard only refuses when the remote folder is *completely* empty.
A wrong `remoteRoot` that contains a few files, or a partial deletion, still propagates
as local deletions.

**Fix:**
- Compare the number of tracked live files with the remote listing. If a large
  fraction (e.g. > 50%) disappeared in one full reconciliation, abort with an error
  and require an explicit confirmation/reset.
- Optionally add a "preview changes" / dry-run command that lists planned deletions
  before applying them.
- Test: a listing that drops most tracked files produces an error, not deletions.

**Done when:** an accidental partial wipe cannot silently delete most of the vault.

---

## P1 — Correctness and duplicate prevention

### 7. Add conflict copies instead of silently discarding the losing edit

**Why:** last-write-wins is intentional, but when both sides changed, the older
version is gone with no trace. This is data loss by design.

**Fix:**
- On a both-changed conflict, before overwriting the loser, save it as a sibling file
  (e.g. `Note (conflict 2026-11-27 16-42, <device>).md`) and let both versions sync.
- Apply the same rule to the upload-conflict path (`resolveUploadConflict`) and the
  `RemoteWinsError` path.
- Add a setting to disable conflict copies.
- Test: both sides edit; both versions survive, one under a conflict name.

**Done when:** no concurrent edit is ever silently lost.

---

### 8. Reduce duplicate creation in concurrent move-vs-edit races

**Why:** device A renames `a.md → b.md`; device B edits `a.md` before seeing the
rename. B uploads the edited `a.md` and downloads `b.md`, leaving both. Confirmed by
simulation. This is the remaining version of the old plugin's "moved files produce
copies" problem.

**Fix:**
- At minimum, detect the pattern "remote deleted path X in the same delta that added
  path Y with the same `rev`/content hash" and treat it as a move, updating local
  paths instead of deleting/uploading.
- If a local edit and a remote move collide, prefer keeping the edited content as a
  conflict copy at the new path rather than leaving two live files.
- Test: simulate A-move + B-edit and assert one canonical path plus an explicit
  conflict copy (or a documented resolution), not two silently competing files.

**Done when:** a move on one device plus an edit on another does not silently produce
two permanent copies.

---

### 9. Handle case collisions and case-only renames

**Why:** `keyOf()` lowercases paths. On case-sensitive Linux, `A.md` and `a.md` map to
one key and one file is silently ignored. Case-only renames may not propagate to
Dropbox.

**Fix:**
- Detect two local files with the same folded key and surface an error instead of
  silently picking one.
- Implement case-only renames as a two-step Dropbox move (`A.md → temp → a.md`) or
  document that they are unsupported.
- Test: two case-differing local files produce a warning; a case-only rename converges.

**Done when:** no local file is silently excluded because of case folding.

---

### 10. Clamp `client_modified` and handle clock skew

**Why:** uploads set `client_modified` to the local mtime. A clock ahead of Dropbox
can cause 400s; Dropbox stores seconds, so near-simultaneous edits can resolve the
wrong way.

**Fix:**
- Clamp `client_modified` to `min(localMtime, now)` (with a small safety margin).
- Document the clock requirement, and consider warning when the local clock differs
  significantly from Dropbox's `server_modified`.
- Test: a future mtime uploads successfully with a clamped timestamp.

**Done when:** a moderately wrong clock does not block uploads.

---

### 11. Make plugin unload cancel or fence in-flight syncs

**Why:** disabling/reloading the plugin mid-sync does not stop the old instance. It
can keep writing `state.json` while the new instance syncs, causing races and lost
state updates.

**Fix:**
- Add an `unloaded` flag checked before every action, persist, and status update.
- Refuse to start a sync after unload; let the new instance take over.
- Test: unload during a fake sync; no further state writes or Dropbox calls occur.

**Done when:** reloading the plugin during a sync cannot corrupt state.

---

## P2 — Resilience, performance, and operations

### 12. Add integration tests with a fake adapter

**Why:** the tests only cover `planSync`/`util`. The `Destination file already
exists!` bug lived in the adapter layer and was invisible to the suite.

**Fix:**
- Build a fake `DataAdapter` (in-memory files, `rename` refusing to overwrite,
  `copy` using `COPYFILE_EXCL`, delete/create events).
- Test `persistState`, `writeLocal`, `scanLocal`, and a full `runSync` against a fake
  Dropbox client.
- Add multi-device scenario tests: delete, offline delete, rename, offline rename,
  move-vs-edit, conflict, state loss.

**Done when:** the adapter/state paths and the known edge cases are covered by tests.

---

### 13. Batch or debounce state persistence

**Why:** state is rewritten after every action and on every local change. During an
initial sync of a large vault this is O(n) writes of a growing JSON file.

**Fix:**
- Persist at most every N actions / N ms, plus once at the end of a run.
- Keep the atomic write and backup.
- Measure a 5k-file initial sync before/after.

**Done when:** initial sync time is dominated by file I/O, not state writes.

---

### 14. Clean up `dirty` entries that never get an action

**Why:** `dirty` is only cleared by `applyAction`. A file marked dirty whose content
ends up matching the synced state (e.g. editor saves the same bytes, or an event fires
after a download) stays dirty forever and disables the hash cache.

**Fix:**
- In `scanLocal`, if the computed hash equals the record hash, delete the dirty entry.
- At the end of a successful sync, drop dirty entries whose current hash matches state.
- Test: a no-op modify event does not force permanent re-hashing.

**Done when:** `dirty` reflects only genuinely changed files.

---

### 15. Define behaviour for multiple windows / same vault

**Why:** two plugin instances on the same vault can race on `state.json` and both sync.
Two vaults pointed at the same `remoteRoot` will fight (no vault identity).

**Fix:**
- Add a vault ID to state and validate it against the remote (see P0 #5).
- Consider a simple lock file or a "sync already running" marker.
- Document the one-vault-per-remote-folder rule.

**Done when:** the plugin detects and refuses unsafe multi-instance/multi-vault
configurations.

---

### 16. Improve progress and failure reporting

**Why:** the status bar shows counts but not which file is being processed or which
ones failed.

**Fix:**
- Show the current file name during long operations.
- Keep a small in-memory list of failed files, shown in the status tooltip and a
  command to copy it.
- Add a "Sync log" view or a debug setting.

**Done when:** a user can tell which file is failing without opening DevTools.

---

### 17. Harden config sync

**Why:** `.obsidian/` is now synced, which brings new failure modes: device-specific
files churn, other plugins' `data.json` can contain secrets, and toggling exclusions
changes which remote files are visible.

**Fix:**
- Add tests for the `.obsidian/` scan path (including the adapter fallback when
  Obsidian does not index a config file) and for toggling `syncConfig` on/off.
- Verify that disabling config sync or adding an exclusion leaves the remote files
  untouched (they should become invisible, not deleted).
- Review the default exclusion list and document the secret-bearing files
  (`plugins/*/data.json`) in the settings UI.
- Consider a preset: "Settings only" (exclude plugin code and plugin data) vs.
  "Everything".
- Watch for config churn: Obsidian rewrites `app.json`, `appearance.json`, and
  `community-plugins.json` often; make sure this does not cause sync loops.

**Done when:** config sync is covered by tests and its exclusions/secret handling are
documented.

---

## P3 — Optional features

- [x] a visible progress bar in the status bar showing `n/total` and the current
      file, so syncing state is visible on desktop and mobile.
- [ ] Mobile-specific testing (adapter rename semantics, memory limits). Added
      fake-adapter coverage for root-list variants, startup scheduling and silent
      failures; still needs on-device verification.

---

## Known limitations (by design, not bugs)

- **Last-write-wins** compares timestamps; devices need roughly correct clocks.
- **Dropbox exposes no deletion timestamp**, so remote edits vs. local deletions use
  the locally recorded deletion time (or `now` when unknown — see P0 #3).
- **Empty folders are not synced**; folders are recreated when files arrive.
- **`.trash/`, `.git/` and the plugin's own folder are always ignored.** `.obsidian/`
  is synced by default now, except the plugin folder, `workspace.json`,
  `workspace-mobile.json`, `.obsidian/cache`, and any custom exclusions. Other
  plugins' `data.json` may contain API keys, so review what you upload.
- **Toggling config sync or changing exclusions can make files disappear from the
  remote view.** Remote files that are now ignored are left in Dropbox, not deleted,
  but a full listing is required after the change (the settings button does this).
- **Files are read fully into memory**, so very large attachments are not ideal.
- **Tombstones are pruned after 180 days**; a device offline longer than that can
  resurrect old files.
- **Cross-device concurrent moves** cannot be fully disambiguated without move
  tracking (see P1 #8).

---

## Suggested milestones

### Milestone 1 — Safe for daily use

P0 #1–#4. After this: no known way for normal editing/downloading to lose a local or
remote change, and one bad file cannot stop the rest.

### Milestone 2 — Safe as the only copy

P0 #5–#6 plus P1 #7–#8. After this: state loss and move-vs-edit collisions are
handled explicitly, and concurrent edits produce conflict copies instead of silent
loss.

### Milestone 3 — Production-ready

P1 #9–#11, P2 #12–#16. After this: case handling, clock skew, reload races, and the
adapter/state paths are tested; performance and failure reporting are acceptable.

---

## Verification checklist for every change

- [ ] `npm run build` passes (typecheck + bundle).
- [ ] `npm test` passes.
- [ ] New behaviour has a test at the right level (`planSync` vs. fake adapter vs.
      multi-device scenario).
- [ ] Failure paths are tested, not just the happy path.
- [ ] The README / this roadmap is updated when semantics change.
- [ ] The built `main.js` is copied to the vault for manual testing.
