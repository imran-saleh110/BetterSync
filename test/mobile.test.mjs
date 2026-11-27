import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

// Own output directory: node --test runs files concurrently and must not race
// with the bundles built by the other test files.
await build({
  entryPoints: { plugin: 'test/plugin-entry.mjs', util: 'src/util.ts' },
  outdir: 'test/.build/mobile',
  format: 'esm',
  platform: 'node',
  bundle: true,
  alias: { obsidian: './test/obsidian-stub.mjs' },
  logLevel: 'silent',
});

const { BetterSyncPlugin, notices } = await import('./.build/mobile/plugin.js');
const { contentHash } = await import('./.build/mobile/util.js');

const bytes = (text) => {
  const encoded = new TextEncoder().encode(text);
  return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
};

function element(tag, cls = '') {
  const el = {
    tag,
    cls,
    text: '',
    style: {},
    children: [],
    firstElementChild: null,
    classList: { toggle() {} },
    setText(text) {
      this.text = text;
    },
  };
  el.createEl = (childTag, options = {}) => {
    const child = element(childTag, options.cls ?? '');
    el.children.push(child);
    if (!el.firstElementChild) el.firstElementChild = child;
    return child;
  };
  return el;
}

function setup({ token = 'test-token', syncConfig = false } = {}) {
  const plugin = Object.create(BetterSyncPlugin.prototype);
  plugin.app = { vault: { adapter: {}, getFiles: () => [] } };
  plugin.config = {
    token,
    remoteRoot: '/bettersync',
    autoSync: false,
    syncConfig,
    configExcludes: [],
  };
  plugin.manifest = { dir: '.obsidian/plugins/bettersync' };
  plugin.state = {
    version: 1,
    files: {},
    pendingMoves: [],
    pendingDeletes: {},
    dirty: {},
    cursor: null,
    cursorRoot: '',
  };
  plugin.suppressedWrites = new Map();
  plugin.syncChain = Promise.resolve();
  plugin.stateChain = Promise.resolve();
  plugin.lastNotice = 0;
  plugin.authWarned = false;
  plugin.running = false;
  plugin.ensuredRoot = '';
  plugin.lastSyncAt = 0;
  plugin.statusMode = 'idle';
  plugin.statusDetail = '';
  plugin.progress = { done: 0, total: 0 };
  plugin.ribbonEl = null;
  plugin.statusEl = element('div');
  plugin.statusTextEl = element('span');
  plugin.progressEl = null;
  plugin.persistState = async () => {};
  notices.length = 0;
  return plugin;
}

async function captureLogs(run) {
  const errors = [];
  const consoleError = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    await run();
  } finally {
    console.error = consoleError;
  }
  return errors;
}

test('the status bar shows progress and the file currently being synced', () => {
  const plugin = setup();
  plugin.progressEl = plugin.statusEl.createEl('div', { cls: 'bettersync-progress' });
  plugin.progressEl.createEl('div', { cls: 'bettersync-progress-bar' });
  plugin.statusMode = 'syncing';
  plugin.statusDetail = '2 changes';
  plugin.progress = { done: 1, total: 2, file: 'notes/a.md' };

  plugin.refreshStatus();

  assert.equal(plugin.statusTextEl.text, 'BetterSync: syncing 1/2 · notes/a.md · 2 changes');
  assert.equal(plugin.progressEl.firstElementChild.style.width, '50%');

  plugin.setStatus('idle');
  assert.equal(plugin.progressEl.style.display, 'none');
});

test('an automatic sync failure always shows a notice and an error status', async () => {
  const plugin = setup();
  const client = {
    async ensureFolder() {
      throw new Error('network down');
    },
  };

  const errors = await captureLogs(() => plugin.runSync(false, client));

  assert.ok(errors.some((line) => /network down/.test(line)));
  assert.ok(notices.some((message) => /BetterSync sync failed: network down/.test(message)), notices.join(' | '));
  assert.equal(plugin.statusMode, 'error');
  assert.match(plugin.statusTextEl.text, /BetterSync: error · network down/);
});

test('a missing token leaves a visible error even after the notice was already shown', async () => {
  const plugin = setup({ token: '' });
  plugin.authWarned = true;

  await plugin.runSync(false);

  assert.equal(plugin.statusMode, 'error');
  assert.equal(plugin.statusTextEl.text, 'BetterSync: error · add a Dropbox token in settings');
  assert.deepEqual(notices, []);
});

test('startup sync runs once even if layout-ready never fires', () => {
  const timers = [];
  const originalWindow = globalThis.window;
  const originalClearTimeout = globalThis.clearTimeout;
  const fakeClearTimeout = (id) => {
    if (id) timers[id - 1].cleared = true;
  };
  globalThis.clearTimeout = fakeClearTimeout;
  globalThis.window = {
    setTimeout(callback, delay) {
      timers.push({ callback, delay, cleared: false });
      return timers.length;
    },
    clearTimeout: fakeClearTimeout,
  };
  try {
    const plugin = setup();
    plugin.config.autoSync = true;
    const enqueued = [];
    plugin.enqueueSync = (manual) => enqueued.push(manual);

    // The fallback is registered first; layout-ready shortens it to 1 second.
    plugin.scheduleStartupSync(5000);
    plugin.scheduleStartupSync(1000);
    assert.deepEqual(timers.map((timer) => timer.delay), [5000, 1000]);
    assert.equal(timers[0].cleared, true);
    assert.deepEqual(enqueued, []);

    timers[1].callback();
    assert.equal(plugin.startupSyncDone, true);
    assert.deepEqual(enqueued, [false]);
    assert.equal(plugin.statusMode, 'queued');
  } finally {
    globalThis.window = originalWindow;
    globalThis.clearTimeout = originalClearTimeout;
  }
});

test('recovery works on adapters that reject a leading slash at the vault root', async () => {
  const original = bytes('original local content');
  const files = { 'a.md.old.bettersync-tmp': original };
  const plugin = setup();
  plugin.app.vault.adapter = {
    async list(folder) {
      if (folder === '/') throw new Error('leading slash not supported');
      if (folder === '') return { files: Object.keys(files), folders: [] };
      throw new Error(`unexpected folder: ${folder}`);
    },
    async exists(path) {
      return Object.hasOwn(files, path);
    },
    async readBinary(path) {
      return files[path].slice(0);
    },
    async stat(path) {
      return { mtime: 1000, size: files[path].byteLength };
    },
    async mkdir() {},
    async writeBinary(path, data) {
      files[path] = data.slice(0);
    },
    async rename(from, to) {
      if (Object.hasOwn(files, to)) throw new Error('destination exists');
      files[to] = files[from];
      delete files[from];
    },
    async remove(path) {
      delete files[path];
    },
  };

  await plugin.recoverInterruptedWrites();

  assert.equal(new TextDecoder().decode(files['a.md']), 'original local content');
  assert.equal(await contentHash(files['a.md']), await contentHash(original));
});
