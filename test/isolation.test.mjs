import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

// Separate output directory: node --test runs files concurrently, so this must
// not race with the bundles built by the other test files.
await build({
  entryPoints: { plugin: 'test/plugin-entry.mjs', util: 'src/util.ts' },
  outdir: 'test/.build/isolation',
  format: 'esm',
  platform: 'node',
  bundle: true,
  alias: { obsidian: './test/obsidian-stub.mjs' },
  logLevel: 'silent',
});

const { DropboxError, BetterSyncPlugin, notices } = await import('./.build/isolation/plugin.js');
const { contentHash } = await import('./.build/isolation/util.js');

const bytes = (text) => {
  const encoded = new TextEncoder().encode(text);
  return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
};

function makeAdapter(files, sizes) {
  return {
    async exists(path) {
      return Object.hasOwn(files, path);
    },
    async readBinary(path) {
      if (!Object.hasOwn(files, path)) throw new Error(`not found: ${path}`);
      return files[path].slice(0);
    },
    async stat(path) {
      if (!Object.hasOwn(files, path)) throw new Error(`not found: ${path}`);
      return { mtime: 1000, size: sizes[path] ?? files[path].byteLength };
    },
    async mkdir() {},
    async rename() {
      throw new Error('unexpected rename in this test');
    },
    async remove(path) {
      delete files[path];
    },
  };
}

function setup(contents, { sizes = {} } = {}) {
  const files = { ...contents };
  notices.length = 0;
  const plugin = Object.create(BetterSyncPlugin.prototype);
  plugin.app = {
    vault: {
      adapter: makeAdapter(files, sizes),
      getFiles: () =>
        Object.entries(files).map(([path, data]) => ({
          path,
          stat: { mtime: 2000, size: sizes[path] ?? data.byteLength },
        })),
    },
  };
  plugin.config = {
    token: 'test-token',
    remoteRoot: '/bettersync',
    autoSync: false,
    syncConfig: false,
    configExcludes: [],
  };
  plugin.manifest = { dir: '.obsidian/plugins/BetterSync' };
  plugin.state = {
    version: 1,
    files: {},
    pendingMoves: [],
    pendingDeletes: {},
    dirty: {},
    cursor: 'cursor-1',
    cursorRoot: '/bettersync',
    lastFullList: Date.now(),
  };
  plugin.suppressedWrites = new Map();
  plugin.authWarned = false;
  plugin.lastNotice = 0;
  plugin.ensuredRoot = '/bettersync';
  plugin.statusMode = 'idle';
  plugin.statusDetail = '';
  plugin.persistState = async () => {};
  return { plugin, files };
}

async function seedSynced(plugin, contents) {
  for (const [path, data] of Object.entries(contents)) {
    plugin.state.files[path] = {
      hash: await contentHash(data),
      rev: 'r1',
      modified: 1000,
      localPath: path,
      localMtime: 1000,
      localSize: data.byteLength,
      deleted: false,
    };
  }
}

/** The remote view as it stood after the successful actions of a run. */
function remoteFromState(plugin) {
  const remote = new Map();
  for (const [key, record] of Object.entries(plugin.state.files)) {
    if (record.deleted) continue;
    remote.set(key, {
      remotePath: '/bettersync/' + key,
      path: key,
      rev: record.rev,
      hash: record.hash,
      modified: record.modified,
    });
  }
  return remote;
}

function fakeClient({ failPath, failError, remote = new Map() } = {}) {
  const uploads = [];
  return {
    uploads,
    async ensureFolder() {},
    async listFolder() {
      return { files: remote, cursor: 'cursor-full' };
    },
    async listChanges() {
      return { files: new Map(), deleted: new Set(), cursor: 'cursor-2' };
    },
    async upload(path) {
      uploads.push(path);
      if (path === failPath) {
        throw failError ?? new DropboxError('invalid name', 400, 'invalid_path');
      }
      return { rev: `rev-${path}`, path_lower: path };
    },
    async download() {
      throw new Error('unexpected download in this test');
    },
    async delete() {},
    async move() {},
    async getMetadata() {
      return null;
    },
  };
}

async function captureLogs(run) {
  const warnings = [];
  const errors = [];
  const describe = (arg) => (arg instanceof Error ? arg.message : String(arg));
  const warn = console.warn;
  const error = console.error;
  console.warn = (...args) => warnings.push(args.map(describe).join(' '));
  console.error = (...args) => errors.push(args.map(describe).join(' '));
  try {
    await run();
  } finally {
    console.warn = warn;
    console.error = error;
  }
  return { warnings, errors };
}

test('one rejected upload does not block later actions and is retried next run', async () => {
  const old = { 'a.md': bytes('a old'), 'b.md': bytes('b old'), 'c.md': bytes('c old') };
  const updated = { 'a.md': bytes('a new'), 'b.md': bytes('b new'), 'c.md': bytes('c new') };
  const { plugin } = setup(updated);
  await seedSynced(plugin, old);
  const oldBHash = plugin.state.files['b.md'].hash;

  const first = fakeClient({ failPath: '/bettersync/b.md' });
  const logs = await captureLogs(() => plugin.runSync(true, first));

  assert.deepEqual(first.uploads, ['/bettersync/a.md', '/bettersync/b.md', '/bettersync/c.md']);
  assert.equal(plugin.state.files['a.md'].hash, await contentHash(updated['a.md']));
  assert.equal(plugin.state.files['b.md'].hash, oldBHash);
  assert.equal(plugin.state.cursor, '');
  assert.equal(plugin.state.lastFullList, 0);
  assert.match(plugin.statusDetail, /1 file failed \(see console\)/);
  assert.ok(notices.some((message) => /1 file failed \(see console\)/.test(message)), notices.join(' | '));
  assert.ok(logs.errors.some((line) => /b\.md/.test(line)), logs.errors.join(' | '));

  // The next run must re-list (cursor was cleared) and re-plan the failed file.
  const second = fakeClient({ remote: remoteFromState(plugin) });
  await captureLogs(() => plugin.runSync(false, second));

  assert.deepEqual(second.uploads, ['/bettersync/b.md']);
  assert.equal(plugin.state.files['b.md'].hash, await contentHash(updated['b.md']));
  assert.notEqual(plugin.state.cursor, '');
  assert.equal(plugin.statusMode, 'idle');
});

test('an auth failure still aborts the run with the existing notice', async () => {
  const { plugin } = setup({ 'a.md': bytes('a new'), 'b.md': bytes('b new') });
  await seedSynced(plugin, { 'a.md': bytes('a old'), 'b.md': bytes('b old') });
  const denied = new DropboxError('unauthorized', 401, 'invalid_access_token');
  const client = fakeClient({ failPath: '/bettersync/a.md', failError: denied });

  await captureLogs(() => plugin.runSync(true, client));

  assert.deepEqual(client.uploads, ['/bettersync/a.md']);
  assert.equal(plugin.state.cursor, 'cursor-1');
  assert.ok(
    notices.some((message) => /token is invalid or expired/.test(message)),
    notices.join(' | '),
  );
});

test('an oversized file is skipped with a warning while other files sync', async () => {
  const { plugin } = setup(
    { 'big.bin': bytes('placeholder'), 'ok.md': bytes('ok new') },
    { sizes: { 'big.bin': 151 * 1024 * 1024 } },
  );
  await seedSynced(plugin, { 'ok.md': bytes('ok old') });
  const client = fakeClient();

  const logs = await captureLogs(() => plugin.runSync(true, client));

  assert.deepEqual(client.uploads, ['/bettersync/ok.md']);
  assert.equal(plugin.state.files['big.bin'], undefined);
  assert.equal(plugin.state.cursor, '');
  assert.match(plugin.statusDetail, /1 file over 150 MB skipped/);
  assert.ok(
    notices.some((message) => /over 150 MB skipped/.test(message)),
    notices.join(' | '),
  );
  assert.ok(
    logs.warnings.some((line) => /big\.bin/.test(line) && /150 MB/.test(line)),
    logs.warnings.join(' | '),
  );
});

test('an oversized download is skipped without writing the local file', async () => {
  const { plugin, files } = setup({});
  const client = {
    async download() {
      return { data: bytes('small'), meta: { size: 200 * 1024 * 1024 } };
    },
  };
  const action = {
    type: 'download',
    key: 'big.bin',
    remote: {
      remotePath: '/bettersync/big.bin',
      path: 'big.bin',
      rev: 'r1',
      hash: 'h1',
      modified: 1000,
    },
    localHash: null,
  };

  await assert.rejects(
    () => plugin.executeAction(client, action),
    (error) => error.name === 'LargeFileError' && /big\.bin/.test(error.message) && /150 MB/.test(error.message),
  );
  assert.equal(Object.hasOwn(files, 'big.bin'), false);
});
