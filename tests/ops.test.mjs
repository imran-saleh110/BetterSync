import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

await build({
	entryPoints: ['src/ops.ts'],
	outfile: 'tests/.build/ops.js',
	format: 'esm',
	platform: 'node',
	bundle: true,
	logLevel: 'silent',
});

const {
	appendOp,
	compactOpsLog,
	createOpsLog,
	deserializeOps,
	latestOps,
	serializeOps,
	superseded,
} = await import('./.build/ops.js');

test('appendOp records a sequence, timestamp and optional fields', () => {
	const log = createOpsLog('vault-a');
	const put = appendOp(log, 'put', 'stable-id', { path: 'note.md', hash: 'abc' }, 1000);

	assert.deepEqual(put, { t: 1000, s: 'vault-a', q: 1, k: 'put', id: 'stable-id', p: 'note.md', h: 'abc' });
	assert.equal(log.q, 1);

	const move = appendOp(log, 'move', 'stable-id', { path: 'new.md', from: 'note.md' }, 2000);
	assert.equal(move.f, 'note.md');
	assert.equal(move.h, undefined);
	assert.equal(log.q, 2);
});

test('operation logs survive serialization and reject invalid data', () => {
	const log = createOpsLog('vault-a');
	appendOp(log, 'delete', 'stable-id', { path: 'note.md' }, 1000);

	assert.deepEqual(deserializeOps(serializeOps(log)), log);
	assert.throws(() => deserializeOps('{"s":"vault-a","q":0}'), /invalid operation log/);
});

test('latestOps orders concurrent operations by time then site and sequence', () => {
	const first = createOpsLog('vault-a');
	appendOp(first, 'put', 'one', {}, 1000);
	const second = createOpsLog('vault-b');
	appendOp(second, 'delete', 'one', {}, 1000);
	appendOp(second, 'put', 'two', {}, 900);

	const latest = latestOps([first, second]);
	assert.deepEqual(latest.map((op) => [op.id, op.s]), [['one', 'vault-b'], ['two', 'vault-b']]);
});

test('superseded ignores older deletes and newer puts or moves', () => {
	const log = createOpsLog('vault-a');
	const deleted = appendOp(log, 'delete', 'one', {}, 1000);
	const laterPut = appendOp(log, 'put', 'one', {}, 2000);
	const laterMove = appendOp(log, 'move', 'one', {}, 3000);
	const newerDelete = appendOp(log, 'delete', 'one', {}, 4000);

	assert.equal(superseded(deleted, [deleted]), false);
	assert.equal(superseded(deleted, [deleted, laterPut]), true);
	assert.equal(superseded(deleted, [deleted, laterPut, laterMove]), true);
	assert.equal(superseded(newerDelete, [deleted, laterPut, laterMove, newerDelete]), false);
});

test('compactOpsLog keeps the newest operation per file and preserves the sequence', () => {
	const log = createOpsLog('vault-a');
	const first = appendOp(log, 'put', 'one', { path: 'old.md', hash: 'aaa' }, 1000);
	appendOp(log, 'move', 'one', { path: 'new.md', from: 'old.md' }, 2000);
	const newest = appendOp(log, 'put', 'one', { path: 'new.md', hash: 'bbb' }, 3000);
	const tombstone = appendOp(log, 'delete', 'two', { path: 'gone.md' }, 1500);
	appendOp(log, 'put', 'two', { path: 'gone.md', hash: 'ccc' }, 500);

	const compacted = compactOpsLog(log);

	assert.deepEqual(compacted.o, [newest, tombstone]);
	assert.equal(compacted.q, log.q);
	assert.equal(compacted.s, 'vault-a');
	assert.equal(log.o.length, 5);
	assert.equal(first.q, 1);
});
