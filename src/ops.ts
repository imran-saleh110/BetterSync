// A small append-only operation log shared through B2.
// Each vault owns one log file, so two devices never rewrite the same object.

export type OpKind = 'put' | 'move' | 'delete';

export interface Op {
	t: number; // milliseconds since epoch
	s: string; // vault that created the operation
	q: number; // per-vault sequence number
	k: OpKind;
	id: string; // stable file ID
	p?: string; // path after the operation
	f?: string; // path before a move
	h?: string; // content SHA-1 of a put
}

export interface OpsLog {
	s: string;
	q: number;
	o: Op[];
}

export function createOpsLog(site: string): OpsLog {
	return { s: site, q: 0, o: [] };
}

export function appendOp(
	log: OpsLog,
	kind: OpKind,
	id: string,
	fields: { path?: string; from?: string; hash?: string },
	now: number = Date.now(),
): Op {
	const op: Op = { t: now, s: log.s, q: ++log.q, k: kind, id };
	if (fields.path !== undefined) op.p = fields.path;
	if (fields.from !== undefined) op.f = fields.from;
	if (fields.hash !== undefined) op.h = fields.hash;
	log.o.push(op);
	return op;
}

export function serializeOps(log: OpsLog): string {
	return JSON.stringify(log);
}

export function deserializeOps(json: string): OpsLog {
	const data = JSON.parse(json);
	if (!data || typeof data !== 'object' || typeof data.s !== 'string'
		|| typeof data.q !== 'number' || !Array.isArray(data.o)) {
		throw new Error('invalid operation log');
	}
	return { s: data.s, q: data.q, o: data.o as Op[] };
}

export function newerOp(a: Op, b: Op): boolean {
	if (a.t !== b.t) return a.t > b.t;
	if (a.s !== b.s) return a.s > b.s;
	return a.q > b.q;
}

export function latestOps(logs: OpsLog[]): Op[] {
	const latest = new Map<string, Op>();
	for (const log of logs) {
		for (const op of log.o) {
			const current = latest.get(op.id);
			if (!current || newerOp(op, current)) latest.set(op.id, op);
		}
	}
	return [...latest.values()];
}

export function superseded(op: Op, all: Op[]): boolean {
	return all.some((candidate) => candidate.id === op.id
		&& candidate.k !== 'delete'
		&& newerOp(candidate, op));
}

// Keep only the newest operation for each file ID. Delete tombstones stay when
// they are the newest operation, so devices that have not synced can still see them.
export function compactOpsLog(log: OpsLog): OpsLog {
	const latest = new Map<string, Op>();
	for (const op of log.o) {
		const current = latest.get(op.id);
		if (!current || newerOp(op, current)) latest.set(op.id, op);
	}
	return { s: log.s, q: log.q, o: [...latest.values()].sort((a, b) => a.q - b.q) };
}
