import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const root = process.cwd();
const vaults = {
	'ObsidianVault-1': 'bettersync/vault-1',
	'ObsidianVault-2': 'bettersync/vault-2',
};

function normalizeKey(key) {
	return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function parseEnv(text) {
	const values = new Map();
	for (const line of text.split(/\r?\n/)) {
		if (!line.trim() || line.trim().startsWith('#')) continue;
		const match = line.match(/^\s*([^:=]+?)\s*[:=]\s*(.*?)\s*$/);
		if (!match) continue;
		const value = match[2].trim().replace(/^(['"])(.*)\1$/, '$2');
		values.set(normalizeKey(match[1]), value);
	}
	return values;
}

function pick(values, names) {
	for (const name of names) {
		const value = values.get(name);
		if (value) return value;
	}
	return undefined;
}

async function readB2Credentials() {
	let text;
	try {
		text = await readFile(path.join(root, 'backblaze.env'), 'utf8');
	} catch (error) {
		if (error.code === 'ENOENT') return null;
		throw error;
	}

	const values = parseEnv(text);
	const bucket = pick(values, ['bucket', 'bucker', 'b2bucket']);
	const keyId = pick(values, ['keyid', 'b2keyid', 'applicationkeyid']);
	const applicationKey = pick(values, ['applicationkey', 'b2applicationkey']);
	if (!bucket || !keyId || !applicationKey) return null;
	return { bucket, keyId, applicationKey };
}

const credentials = await readB2Credentials();
if (!credentials) {
	console.log('backblaze.env not found or incomplete; skipped B2 settings');
}

for (const [vault, defaultPrefix] of Object.entries(vaults)) {
	const target = path.join(root, vault, '.obsidian', 'plugins', 'bettersync');
	await mkdir(target, { recursive: true });
	for (const file of ['main.js', 'manifest.json']) {
		await copyFile(path.join(root, file), path.join(target, file));
	}

	if (credentials) {
		const dataFile = path.join(target, 'data.json');
		let existing = {};
		try {
			existing = JSON.parse(await readFile(dataFile, 'utf8'));
		} catch {
			// A fresh vault has no plugin data yet.
		}
		const settings = {
			...existing,
			...credentials,
			prefix: defaultPrefix,
		};
		await writeFile(dataFile, `${JSON.stringify(settings, null, 2)}\n`);
	}

	console.log(`Installed BetterSync into ${vault}`);
}
