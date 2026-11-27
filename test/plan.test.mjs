import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

await build({
  entryPoints: ['src/sync.ts', 'src/util.ts'],
  outdir: 'test/.build',
  format: 'esm',
  platform: 'node',
  bundle: true,
  logLevel: 'silent',
});

const { checkDownloadTarget, planSync, resolveUploadConflict } = await import('./.build/sync.js');
const { contentHash, isIgnored, keyOf, toRemotePath, fromRemotePath, headerSafeJson } = await import(
  './.build/util.js'
);

const baseState = () => ({
  version: 1,
  files: {},
  pendingMoves: [],
  pendingDeletes: {},
});

const local = (hash, mtime = 1000, path = 'a.md') => new Map([[keyOf(path), { path, hash, mtime }]]);
const remoteFile = (rev, hash, modified = 1000, path = 'a.md') => ({
  remotePath: '/bettersync/' + path,
  path,
  rev,
  hash,
  modified,
});
const remote = (file) => new Map(file ? [[keyOf(file.path), file]] : []);

test('unchanged files produce no actions', () => {
  const state = baseState();
  state.files['a.md'] = { hash: 'h1', rev: 'r1', modified: 1000, localPath: 'a.md' };
  assert.deepEqual(planSync(local('h1'), remote(remoteFile('r1', 'h1')), state), []);
});

test('local-only change uploads with expected remote rev', () => {
  const state = baseState();
  state.files['a.md'] = { hash: 'h1', rev: 'r1', modified: 1000, localPath: 'a.md' };
  const actions = planSync(local('h2', 2000), remote(remoteFile('r1', 'h1')), state);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].type, 'upload');
  assert.equal(actions[0].expectedRev, 'r1');
});

test('remote-only change downloads', () => {
  const state = baseState();
  state.files['a.md'] = { hash: 'h1', rev: 'r1', modified: 1000, localPath: 'a.md' };
  const actions = planSync(local('h1'), remote(remoteFile('r2', 'h2', 2000)), state);
  assert.equal(actions[0].type, 'download');
});

test('newer local content wins a both-changed conflict', () => {
  const state = baseState();
  state.files['a.md'] = { hash: 'h0', rev: 'r0', modified: 500, localPath: 'a.md' };
  const actions = planSync(local('h-local', 3000), remote(remoteFile('r1', 'h-remote', 2000)), state);
  assert.equal(actions[0].type, 'upload');
});

test('newer remote content wins a both-changed conflict', () => {
  const state = baseState();
  state.files['a.md'] = { hash: 'h0', rev: 'r0', modified: 500, localPath: 'a.md' };
  const actions = planSync(local('h-local', 2000), remote(remoteFile('r1', 'h-remote', 3000)), state);
  assert.equal(actions[0].type, 'download');
});

test('local deletion removes the unchanged remote file', () => {
  const state = baseState();
  state.files['a.md'] = { hash: 'h1', rev: 'r1', modified: 1000, localPath: 'a.md' };
  const actions = planSync(new Map(), remote(remoteFile('r1', 'h1')), state);
  assert.equal(actions[0].type, 'deleteRemote');
});

test('remote deletion removes the unchanged local file', () => {
  const state = baseState();
  state.files['a.md'] = { hash: 'h1', rev: 'r1', modified: 1000, localPath: 'a.md' };
  const actions = planSync(local('h1'), new Map(), state);
  assert.equal(actions[0].type, 'deleteLocal');
});

test('both deletions create only a tombstone', () => {
  const state = baseState();
  state.files['a.md'] = { hash: 'h1', rev: 'r1', modified: 1000, localPath: 'a.md' };
  const actions = planSync(new Map(), new Map(), state);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].type, 'tombstone');
});

test('remote edit after a local deletion restores the file', () => {
  const state = baseState();
  state.files['a.md'] = { hash: 'h1', rev: 'r1', modified: 1000, localPath: 'a.md' };
  state.pendingDeletes['a.md'] = 2000;
  const actions = planSync(new Map(), remote(remoteFile('r2', 'h2', 3000)), state);
  assert.equal(actions[0].type, 'download');
});

test('local deletion after a remote edit deletes the remote file', () => {
  const state = baseState();
  state.files['a.md'] = { hash: 'h1', rev: 'r1', modified: 1000, localPath: 'a.md' };
  state.pendingDeletes['a.md'] = 4000;
  const actions = planSync(new Map(), remote(remoteFile('r2', 'h2', 3000)), state);
  assert.equal(actions[0].type, 'deleteRemote');
});

test('a deletion while Obsidian was closed keeps a newer remote edit', () => {
  const state = baseState();
  state.files['a.md'] = { hash: 'h1', rev: 'r1', modified: 1000, localPath: 'a.md' };
  // No pendingDeletes entry: the file was deleted while the app was closed.
  const actions = planSync(new Map(), remote(remoteFile('r2', 'h2', 3000)), state);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].type, 'download');
});

test('a deletion while Obsidian was closed still removes an unchanged remote', () => {
  const state = baseState();
  state.files['a.md'] = { hash: 'h1', rev: 'r1', modified: 1000, localPath: 'a.md' };
  const actions = planSync(new Map(), remote(remoteFile('r1', 'h1', 1000)), state);
  assert.equal(actions[0].type, 'deleteRemote');
});

test('a rev-only remote change does not count as a newer edit', () => {
  const state = baseState();
  state.files['a.md'] = { hash: 'h1', rev: 'r1', modified: 1000, localPath: 'a.md' };
  const actions = planSync(new Map(), remote(remoteFile('r2', 'h1', 1000)), state);
  assert.equal(actions[0].type, 'deleteRemote');
});

test('deleteRemote carries the planner decision threshold', () => {
  const state = baseState();
  state.files['a.md'] = { hash: 'h1', rev: 'r1', modified: 1000, localPath: 'a.md' };
  const [unknown] = planSync(new Map(), remote(remoteFile('r1', 'h1', 1000)), state);
  assert.equal(unknown.knownDeleteTime, null);
  assert.equal(unknown.lastSyncedModified, 1000);

  state.pendingDeletes['a.md'] = 2500;
  const [known] = planSync(new Map(), remote(remoteFile('r1', 'h1', 1000)), state);
  assert.equal(known.knownDeleteTime, 2500);
});

test('path helpers and header-safe JSON', () => {
  assert.equal(toRemotePath('Folder/নোট.md', '/bettersync'), '/bettersync/Folder/নোট.md');
  assert.equal(fromRemotePath('/bettersync/folder/নোট.md', '/bettersync'), 'folder/নোট.md');
  assert.equal(fromRemotePath('/other/note.md', '/bettersync'), null);
  assert.equal(headerSafeJson({ path: '/নোট.md' }), '{"path":"/\\u09a8\\u09cb\\u099f.md"}');
});

test('upload conflicts reconcile against the real Dropbox file', () => {
  const localFile = { path: 'Attachments/IMG_1.png', hash: 'local-hash', mtime: 3000 };
  const sameContent = {
    ...remoteFile('real-rev', 'local-hash', 2000, 'Attachments/IMG_1.png'),
  };
  assert.equal(resolveUploadConflict(localFile, sameContent), 'adopt');

  const newerRemote = {
    ...remoteFile('real-rev', 'remote-hash', 4000, 'Attachments/IMG_1.png'),
  };
  assert.equal(resolveUploadConflict(localFile, newerRemote), 'remote');

  const olderRemote = {
    ...remoteFile('real-rev', 'remote-hash', 2000, 'Attachments/IMG_1.png'),
  };
  assert.equal(resolveUploadConflict(localFile, olderRemote), 'retry');
});

test('Unicode-equivalent names collapse to one key', () => {
  assert.equal(keyOf('notes/café.md'), keyOf('notes/cafe\u0301.md'));
});

test('config folder is ignored unless config sync is enabled', () => {
  assert.equal(isIgnored('.obsidian/app.json'), true);
  assert.equal(isIgnored('.obsidian/app.json', { syncConfig: false }), true);
  assert.equal(isIgnored('.obsidian/app.json', { syncConfig: true }), false);
  assert.equal(isIgnored('.obsidian/plugins/other/main.js', { syncConfig: true }), false);
});

test('the plugin own folder and trash/git stay ignored with config sync on', () => {
  assert.equal(isIgnored('.obsidian/plugins/bettersync/data.json', { syncConfig: true }), true);
  assert.equal(isIgnored('.obsidian/plugins/bettersync/state.json', { syncConfig: true }), true);
  assert.equal(
    isIgnored('.obsidian/plugins/bettersync/data.json', {
      syncConfig: true,
      ownPluginDir: '.obsidian/plugins/bettersync',
    }),
    true,
  );
  assert.equal(isIgnored('.trash/old.md', { syncConfig: true }), true);
  assert.equal(isIgnored('.git/config', { syncConfig: true }), true);
  assert.equal(isIgnored('notes/a.md', { syncConfig: true }), false);
  assert.equal(isIgnored('obsidian', { syncConfig: true }), false);
});

test('config exclusions match files and whole folders', () => {
  const options = {
    syncConfig: true,
    configExcludes: ['.obsidian/workspace.json', '.obsidian/cache'],
  };
  assert.equal(isIgnored('.obsidian/workspace.json', options), true);
  assert.equal(isIgnored('.obsidian/workspace-mobile.json', options), false);
  assert.equal(isIgnored('.obsidian/cache/index.bin', options), true);
  assert.equal(isIgnored('.obsidian/app.json', options), false);
  assert.equal(isIgnored('.obsidian/cachex/app.json', options), false);
});

test('content hash matches Dropbox block-hash algorithm', async () => {
  const bytes = new TextEncoder().encode('hello bettersync');
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const hash = await contentHash(buffer);
  const blockDigest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
  const expected = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', blockDigest)))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  assert.equal(hash, expected);

  const empty = await contentHash(new ArrayBuffer(0));
  const emptyDigest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new ArrayBuffer(0))))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  assert.equal(empty, emptyDigest);
});

test('downloads remember the local hash they were planned against', () => {
  const state = baseState();
  state.files['a.md'] = { hash: 'h1', rev: 'r1', modified: 1000, localPath: 'a.md' };
  const actions = planSync(local('h1'), remote(remoteFile('r2', 'h2', 2000)), state);
  assert.equal(actions[0].type, 'download');
  assert.equal(actions[0].localHash, 'h1');

  const fresh = planSync(new Map(), remote(remoteFile('r2', 'h2', 2000)), baseState());
  assert.equal(fresh[0].type, 'download');
  assert.equal(fresh[0].localHash, null);
});

test('a download is applied only when the local file still matches the plan', () => {
  assert.equal(checkDownloadTarget('h1', 'h1'), 'ok');
  assert.equal(checkDownloadTarget(null, null), 'ok');
  assert.equal(checkDownloadTarget('h1', 'h2'), 'changed');
  assert.equal(checkDownloadTarget(null, 'h2'), 'created');
  assert.equal(checkDownloadTarget('h1', null), 'deleted');
});
