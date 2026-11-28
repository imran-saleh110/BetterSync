import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const root = process.cwd();
const vaults = ['ObsidianVault-1', 'ObsidianVault-2'];

for (const vault of vaults) {
	const target = path.join(root, vault, '.obsidian', 'plugins', 'bettersync');
	await mkdir(target, { recursive: true });
	for (const file of ['main.js', 'manifest.json']) {
		await copyFile(path.join(root, file), path.join(target, file));
	}
	console.log(`Installed BetterSync into ${vault}`);
}
