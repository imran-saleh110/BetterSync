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
    entryPoints: ['src/main.ts'],
    outfile: 'test/.build/main-plugin.js',
    format: 'esm',
    platform: 'node',
    bundle: true,
    alias: { obsidian: './test/obsidian-stub.mjs' },
    logLevel: 'silent',
  }),
]);

const { default: ObsyncPlugin } = await import('./.build/main-plugin.js');
const { contentHash } = await import('./.build/util-main.js');

const bytes = (text) => {
  const encoded = new TextEncoder().encode(text);
  return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
};

function makeAdapter(files) {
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
      // Obsidian's adapter refuses to overwrite an existing destination.
      if (Object.hasOwn(files, to)) throw new Error('Destination file already exists!');
      files[to] = files[from];
      delete files[from];
    },
    async remove(path) {
      delete files[path];
    },
  };
}

function setup(initial) {
  const files = { ...initial };
  const plugin = Object.create(ObsyncPlugin.prototype);
  plugin.app = { vault: { adapter: makeAdapter(files) } };
  plugin.state = {
    version: 1,
    files: {},
    pendingMoves: [],
    pendingDeletes: {},
    dirty: {},
  };
  plugin.config = { remoteRoot: '/obsync', syncConfig: false, configExcludes: [] };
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
      remotePath: '/obsync/a.md',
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

  await expectSkip(plugin.executeAction(client, downloadAction(before === 'x' ? before : 'old-hash')));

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
  assert.equal(result.remotePath, '/obsync/a.md');
  assert.equal(await contentHash(files['a.md']), remoteHash);
});
