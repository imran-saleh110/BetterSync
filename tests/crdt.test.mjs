import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

await build({
	entryPoints: ['src/crdt.ts'],
	outfile: 'tests/.build/crdt.js',
	format: 'esm',
	platform: 'node',
	bundle: true,
	logLevel: 'silent',
});

const {
	createDoc,
	applyLocalText,
	mergeDocs,
	renderText,
	serializeDoc,
	deserializeDoc,
} = await import('./.build/crdt.js');

const replica = (doc, site) => ({ ...structuredClone(doc), site });

test('createDoc and renderText round-trip plain text', () => {
	const text = 'first\nsecond\nthird';
	assert.equal(renderText(createDoc(text, 'site-a')), text);
});

test('applyLocalText preserves line identity for unchanged lines', () => {
	const doc = createDoc('a\nb\nc', 'site-a');
	const originalIds = doc.atoms.map((atom) => atom.id);
	applyLocalText(doc, 'a\nB\nc');
	assert.deepEqual(doc.atoms.slice(0, 3).map((atom) => atom.id), originalIds);
	assert.equal(doc.atoms[1].deleted, true);
	assert.equal(renderText(doc), 'a\nB\nc');
});

test('mergeDocs combines concurrent insertions at different positions', () => {
	const base = createDoc('a\nb', 'base');
	const a = applyLocalText(replica(base, 'site-a'), 'x\na\nb');
	const b = applyLocalText(replica(base, 'site-b'), 'a\nb\ny');
	const merged = mergeDocs(a, b);
	const text = renderText(merged);
	assert.equal(text.includes('x'), true);
	assert.equal(text.includes('y'), true);
	assert.equal(text.indexOf('x') < text.indexOf('y'), true);
});

test('mergeDocs is deterministic regardless of argument order', () => {
	const base = createDoc('a\nb\nc', 'base');
	const a = applyLocalText(replica(base, 'site-a'), 'A\nb\nc');
	const b = applyLocalText(replica(base, 'site-b'), 'a\nB\nc');
	assert.equal(renderText(mergeDocs(a, b)), renderText(mergeDocs(b, a)));
});

test('mergeDocs keeps concurrent edits to the same line as separate lines', () => {
	const base = createDoc('line', 'base');
	const a = applyLocalText(replica(base, 'site-a'), 'from A');
	const b = applyLocalText(replica(base, 'site-b'), 'from B');
	const text = renderText(mergeDocs(a, b));
	assert.equal(text.includes('from A'), true);
	assert.equal(text.includes('from B'), true);
});

test('mergeDocs propagates deletions', () => {
	const base = createDoc('a\nb\nc', 'base');
	const a = applyLocalText(replica(base, 'site-a'), 'a\nc');
	const b = applyLocalText(replica(base, 'site-b'), 'a\nb\nC');
	const text = renderText(mergeDocs(a, b));
	assert.equal(text.includes('b'), false);
	assert.equal(text.includes('C'), true);
});

test('serializeDoc and deserializeDoc round-trip a document', () => {
	const doc = applyLocalText(createDoc('one\ntwo', 'site-a'), 'one\nTWO\nthree');
	const restored = deserializeDoc(serializeDoc(doc));
	assert.equal(renderText(restored), renderText(doc));
	assert.equal(restored.clock, doc.clock);
	assert.equal(restored.site, doc.site);
});

test('deserializeDoc rejects malformed documents', () => {
	assert.throws(() => deserializeDoc('{}'), /invalid CRDT document/);
	assert.throws(() => deserializeDoc('not json'));
});
