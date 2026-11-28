// Single bundle entry so tests share one Obsidian stub identity with the plugin.
export { default as BetterSyncPlugin, VIEW_TYPE_BETTERSYNC } from '../src/main.ts';
export { notices, setRequestUrlHandler, TFile, makeApp, makeManifest } from 'obsidian';
