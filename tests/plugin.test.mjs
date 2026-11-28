import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

await build({
	entryPoints: ['tests/plugin-entry.mjs'],
	outfile: 'tests/.build/plugin.js',
	format: 'esm',
	platform: 'node',
	bundle: true,
	alias: { obsidian: './tests/obsidian-stub.mjs' },
	logLevel: 'silent',
});

const { BetterSyncPlugin, notices, makeApp, makeManifest, VIEW_TYPE_BETTERSYNC } =
	await import('./.build/plugin.js');

const makePlugin = async () => {
	const plugin = new BetterSyncPlugin(makeApp(), makeManifest());
	await plugin.onload();
	return plugin;
};

test('plugin registers ribbon, command, view and settings on load', async () => {
	const plugin = await makePlugin();
	assert.equal(plugin.ribbonIcons.length, 1);
	assert.equal(plugin.commands.length, 2);
	assert.equal(plugin.commands[0].id, 'sync-now');
	assert.equal(plugin.commands[1].id, 'show-sync-panel');
	assert.equal(plugin.views[0].type, VIEW_TYPE_BETTERSYNC);
	assert.equal(plugin.settingTabs.length, 1);
	assert.equal(plugin.ribbonIcons[0].el.getAttribute('aria-label'), 'BetterSync: idle');
	assert.equal(plugin.app.workspace.rightLeaf.viewState.type, VIEW_TYPE_BETTERSYNC);
	assert.equal(plugin.app.workspace.rightLeaf.revealed, true);
});

test('setSyncing changes the ribbon state and ignores redundant calls', async () => {
	const plugin = await makePlugin();
	const icon = plugin.ribbonIcons[0].el;

	plugin.setSyncing(true);
	assert.equal(icon.getAttribute('aria-label'), 'BetterSync: syncing');
	assert.equal(icon.getAttribute('data-sync-state'), 'syncing');
	assert.equal(icon.getAttribute('icon'), 'loader');

	plugin.setSyncing(true);
	assert.equal(icon.getAttribute('icon'), 'loader');

	plugin.setSyncing(false);
	assert.equal(icon.getAttribute('aria-label'), 'BetterSync: idle');
	assert.equal(icon.getAttribute('icon'), 'refresh-cw');
});

test('syncNow reports that sync is not built yet and returns to idle', async () => {
	notices.length = 0;
	const plugin = await makePlugin();

	await plugin.commands[0].callback();

	assert.deepEqual(notices, ['BetterSync: sync is not implemented yet']);
	assert.equal(plugin.syncing, false);
	assert.equal(plugin.ribbonIcons[0].el.getAttribute('data-sync-state'), 'idle');
	const logItems = plugin.app.workspace.rightLeaf.view.contentEl.children[1].children;
	assert.deepEqual(logItems.map((item) => item.text), ['Sync is not implemented yet']);
});

test('settings persist across plugin instances', async () => {
	const plugin = await makePlugin();
	plugin.settings.bucket = 'test-bucket';
	plugin.settings.keyId = 'test-key';
	plugin.settings.applicationKey = 'secret';
	plugin.settings.prefix = 'vault-1';
	await plugin.saveSettings();

	const restored = new BetterSyncPlugin(makeApp(), makeManifest());
	await restored.onload();

	assert.equal(restored.settings.bucket, 'test-bucket');
	assert.equal(restored.settings.keyId, 'test-key');
	assert.equal(restored.settings.applicationKey, 'secret');
	assert.equal(restored.settings.prefix, 'vault-1');
});

test('settings tab exposes the four B2 fields', async () => {
	const plugin = await makePlugin();
	const tab = plugin.settingTabs[0];
	tab.display();

	assert.deepEqual(tab.containerEl.settings.map((setting) => setting.name), [
		'Bucket',
		'Key ID',
		'Application key',
		'Remote prefix',
	]);
	assert.equal(tab.containerEl.settings[2].texts[0].inputEl.type, 'password');
});
