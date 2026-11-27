// Single bundle entry so tests share one DropboxError class identity with the plugin.
export { default as BetterSyncPlugin } from '../src/main.ts';
export { DropboxError } from '../src/dropbox.ts';
export { notices } from 'obsidian';
