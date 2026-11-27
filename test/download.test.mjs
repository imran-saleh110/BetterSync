import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

await Promise.all([
  build({
    entryPoints: ['src/util.ts'],
    outfile: 'test/.build/util-main.js',
    format: 'esm',
    platform: 'node',
    bundle: true,
    logLevel: 'silent',
  }),
  build({
    entryPoints: ['test/plugin-entry.mjs'],
    outfile: 'test/.build/main-plugin.js',
    format: 'esm',
    platform: 'node',
    bundle: true,
    alias: { obsidian: './test/obsidian-stub.mjs' },
    logLevel: 'silent',
  }),
]);

const { DropboxError, BetterSyncPlugin } = await import('./.build/main-plugin.js');
const { contentHash } = await import('./.build/util-main.js');

const bytes = (text) => {
  const encoded = new TextEncoder().encode(text);
  return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
};

function makeAdapter(files, hooks = {}) {
  const mtimes = {};
  return {
    async exists(path) {
      return Object.hasOwn(files, path);
    },
    async readBinary(path) {
      if (!Object.hasOwn(files, path)) throw new Error(`not found: ${path}`);
      return files[path].slice(0);
    },
    async writeBinary(path, data, options) {
      files[path] = data.slice(0);
      if (options?.mtime) mtimes[path] = options.mtime;
    },
    async stat(path) {
      return { mtime: mtimes[path] ?? 0, size: files[path].byteLength };
    },
    async mkdir() {},
    async rename(from, to) {
      if (hooks.failRename?.(from, to)) throw new Error('injected rename failure');
      // Obsidian's adapter refuses to overwrite an existing destination.
      if (Object.hasOwn(files, to)) throw new Error('Destination file already exists!');
      files[to] = files[from];
      delete files[from];
    },
    async remove(path) {
      delete files[path];
    },
    async list(folder) {
      const prefix = folder === '/' || folder === '' ? '' : folder.replace(/^\/+/, '') + '/';
      const relative = Object.keys(files)
        .filter((path) => path.startsWith(prefix))
        .map((path) => path.slice(prefix.length));
      return {
        files: relative.filter((path) => !path.includes('/')),
        folders: [...new Set(relative.filter((path) => path.includes('/')).map((path) => path.split('/')[0]))],
      };
    },
  };
}

function setup(initial, hooks) {
  const files = { ...initial };
  const plugin = Object.create(BetterSyncPlugin.prototype);
  plugin.app = { vault: { adapter: makeAdapter(files, hooks) } };
  plugin.state = {
    version: 1,
    files: {},
    pendingMoves: [],
    pendingDeletes: {},
    dirty: {},
  };
  plugin.config = {
    remoteRoot: '/bettersync',
    syncConfig: false,
    configExcludes: [],
    autoSync: false,
  };
  plugin.manifest = { dir: '.obsidian/plugins/BetterSync' };
  plugin.suppressedWrites = new Map();
  plugin.persistState = async () => {};
  return { plugin, files };
}

const remoteData = bytes('remote version');
const remoteHash = await contentHash(remoteData);
const client = { async download() { return { data: remoteData }; } };

function downloadAction(plannedHash) {
  return {
    type: 'download',
    key: 'a.md',
    remote: {
      remotePath: '/bettersync/a.md',
      path: 'a.md',
      rev: 'r2',
      hash: remoteHash,
      modified: 2000,
    },
    localHash: plannedHash,
  };
}

async function expectSkip(promise) {
  await assert.rejects(promise, (error) => error.constructor.name === 'SkipAction');
}

test('a download leaves a locally edited file untouched', async () => {
  const edited = bytes('local edit made during download');
  const { plugin, files } = setup({ 'a.md': edited });
  const before = await contentHash(files['a.md']);

  await expectSkip(plugin.executeAction(client, downloadAction('old-hash')));

  assert.equal(await contentHash(files['a.md']), before);
  assert.equal(new TextDecoder().decode(files['a.md']), 'local edit made during download');
});

test('a download does not resurrect a file deleted during the download', async () => {
  const { plugin, files } = setup({});
  await expectSkip(plugin.executeAction(client, downloadAction('old-hash')));
  assert.equal(Object.hasOwn(files, 'a.md'), false);
});

test('a download does not overwrite a file created while it was in flight', async () => {
  const created = bytes('created on this device');
  const { plugin, files } = setup({ 'a.md': created });
  await expectSkip(plugin.executeAction(client, downloadAction(null)));
  assert.equal(new TextDecoder().decode(files['a.md']), 'created on this device');
});

test('an unchanged local file is replaced by the download', async () => {
  const original = bytes('synced version');
  const { plugin, files } = setup({ 'a.md': original });
  const result = await plugin.executeAction(client, downloadAction(await contentHash(original)));

  assert.equal(new TextDecoder().decode(files['a.md']), 'remote version');
  assert.equal(result.remotePath, '/bettersync/a.md');
  assert.equal(await contentHash(files['a.md']), remoteHash);
});

test('vault events from our own write do not become phantom deletes', async () => {
  const original = bytes('synced version');
  const { plugin, files } = setup({ 'a.md': original });
  await plugin.writeLocal('a.md', remoteData, remoteHash, 2000);

  // Obsidian's watcher can deliver these after writeLocal has returned.
  plugin.onDelete({ path: 'a.md' });
  plugin.onLocalChange({ path: 'a.md' });

  assert.deepEqual(plugin.state.pendingDeletes, {});
  assert.deepEqual(plugin.state.dirty, {});
  assert.equal(new TextDecoder().decode(files['a.md']), 'remote version');
});

test('a real delete after the suppression window is recorded', async () => {
  const { plugin } = setup({});
  plugin.suppressWrite(['a.md']);
  plugin.suppressedWrites.set('a.md', Date.now() - 20_000);
  plugin.onDelete({ path: 'a.md' });
  assert.equal(Object.hasOwn(plugin.state.pendingDeletes, 'a.md'), true);
});

test('a failed replacement restores the original file', async () => {
  const original = bytes('original local content');
  const { plugin, files } = setup(
    { 'a.md': original },
    { failRename: (from) => from.endsWith('.new.bettersync-tmp') },
  );

  await assert.rejects(() => plugin.writeLocal('a.md', remoteData, remoteHash, 2000));

  assert.equal(new TextDecoder().decode(files['a.md']), 'original local content');
  assert.equal(Object.hasOwn(files, 'a.md.old.bettersync-tmp'), false);
});

test('startup recovery restores a file whose replacement was interrupted', async () => {
  const original = bytes('original local content');
  const { plugin, files } = setup({
    'a.md.old.bettersync-tmp': original,
    'a.md.new.bettersync-tmp': remoteData,
  });

  await plugin.recoverInterruptedWrites();

  assert.equal(new TextDecoder().decode(files['a.md']), 'original local content');
  assert.equal(Object.hasOwn(files, 'a.md.old.bettersync-tmp'), false);
  assert.equal(Object.hasOwn(files, 'a.md.new.bettersync-tmp'), false);
});

test('startup recovery discards an unverified temp instead of restoring it', async () => {
  const { plugin, files } = setup({ 'a.md.new.bettersync-tmp': remoteData });

  await plugin.recoverInterruptedWrites();

  assert.equal(Object.hasOwn(files, 'a.md'), false);
  assert.equal(Object.hasOwn(files, 'a.md.new.bettersync-tmp'), false);
});

function conflictClient() {
  let calls = 0;
  return {
    async delete() {
      calls += 1;
      if (calls === 1) throw new DropboxError('conflict', 409, 'conflict');
      return undefined;
    },
    async getMetadata() {
      return {
        remotePath: '/bettersync/a.md',
        path: 'a.md',
        rev: 'r3',
        hash: remoteHash,
        modified: 3000,
      };
    },
  };
}

const deleteAction = (knownDeleteTime, lastSyncedModified = 1000) => ({
  type: 'deleteRemote',
  key: 'a.md',
  remotePath: '/bettersync/a.md',
  rev: 'r1',
  knownDeleteTime,
  lastSyncedModified,
});

test('a delete conflict never removes a newer remote edit with unknown delete time', async () => {
  const { plugin } = setup({});
  await assert.rejects(
    () => plugin.executeAction(conflictClient(), deleteAction(null)),
    (error) => error.constructor.name === 'RemoteWinsError',
  );
});

test('a delete conflict still uses an exact known deletion time', async () => {
  const { plugin } = setup({});
  await plugin.executeAction(conflictClient(), deleteAction(4000));
});
