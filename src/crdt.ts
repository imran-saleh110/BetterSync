// A small line-based RGA CRDT for Markdown notes.
// Each line is an atom with a unique ID and a predecessor. Concurrent inserts
// are ordered deterministically by ID; deletions are kept as tombstones.

export interface CrdtId {
	c: number;
	s: string;
}

export interface CrdtAtom {
	id: CrdtId;
	after: CrdtId | null;
	text: string;
	deleted: boolean;
}

export interface CrdtDoc {
	site: string;
	clock: number;
	atoms: CrdtAtom[];
}

const idKey = (id: CrdtId): string => `${id.c}:${id.s}`;

function compareIdDesc(a: CrdtId, b: CrdtId): number {
	if (a.c !== b.c) return b.c - a.c;
	return a.s < b.s ? 1 : a.s > b.s ? -1 : 0;
}

export function createDoc(text: string, site: string): CrdtDoc {
	const doc: CrdtDoc = { site, clock: 0, atoms: [] };
	let after: CrdtId | null = null;
	for (const line of text.split('\n')) {
		const id = { c: ++doc.clock, s: site };
		doc.atoms.push({ id, after, text: line, deleted: false });
		after = id;
	}
	return doc;
}

function renderAtoms(doc: CrdtDoc): CrdtAtom[] {
	const children = new Map<string, CrdtAtom[]>();
	for (const atom of doc.atoms) {
		const key = atom.after ? idKey(atom.after) : 'root';
		const list = children.get(key) ?? [];
		list.push(atom);
		children.set(key, list);
	}
	for (const list of children.values()) list.sort((a, b) => compareIdDesc(a.id, b.id));

	const result: CrdtAtom[] = [];
	const visit = (key: string): void => {
		for (const atom of children.get(key) ?? []) {
			if (!atom.deleted) result.push(atom);
			visit(idKey(atom.id));
		}
	};
	visit('root');
	return result;
}

export function renderText(doc: CrdtDoc): string {
	return renderAtoms(doc).map((atom) => atom.text).join('\n');
}

interface LineEdit {
	type: 'keep' | 'delete' | 'insert';
	oldIndex?: number;
	line?: string;
}

function diffLines(oldLines: string[], newLines: string[]): LineEdit[] {
	const n = oldLines.length;
	const m = newLines.length;
	const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			lcs[i][j] = oldLines[i] === newLines[j]
				? lcs[i + 1][j + 1] + 1
				: Math.max(lcs[i + 1][j], lcs[i][j + 1]);
		}
	}

	const edits: LineEdit[] = [];
	let i = 0;
	let j = 0;
	while (i < n || j < m) {
		if (i < n && j < m && oldLines[i] === newLines[j]) {
			edits.push({ type: 'keep', oldIndex: i });
			i++;
			j++;
		} else if (j < m && (i >= n || lcs[i][j + 1] >= lcs[i + 1][j])) {
			edits.push({ type: 'insert', line: newLines[j] });
			j++;
		} else {
			edits.push({ type: 'delete', oldIndex: i });
			i++;
		}
	}
	return edits;
}

export function applyLocalText(doc: CrdtDoc, text: string): CrdtDoc {
	const visible = renderAtoms(doc);
	const edits = diffLines(visible.map((atom) => atom.text), text.split('\n'));
	let lastId: CrdtId | null = null;
	for (const edit of edits) {
		if (edit.type === 'keep') {
			lastId = visible[edit.oldIndex!].id;
		} else if (edit.type === 'delete') {
			visible[edit.oldIndex!].deleted = true;
		} else {
			const id = { c: ++doc.clock, s: doc.site };
			doc.atoms.push({ id, after: lastId, text: edit.line!, deleted: false });
			lastId = id;
		}
	}
	return doc;
}

export function mergeDocs(local: CrdtDoc, remote: CrdtDoc): CrdtDoc {
	const atoms = new Map<string, CrdtAtom>();
	for (const atom of [...local.atoms, ...remote.atoms]) {
		const key = idKey(atom.id);
		const existing = atoms.get(key);
		if (!existing) {
			atoms.set(key, { ...atom });
		} else if (atom.deleted) {
			existing.deleted = true;
		}
	}
	return {
		site: local.site,
		clock: Math.max(local.clock, remote.clock),
		atoms: [...atoms.values()],
	};
}

export function serializeDoc(doc: CrdtDoc): string {
	return JSON.stringify({
		s: doc.site,
		c: doc.clock,
		a: doc.atoms.map((atom) => [
			atom.id.c,
			atom.id.s,
			atom.after ? [atom.after.c, atom.after.s] : null,
			atom.text,
			atom.deleted ? 1 : 0,
		]),
	});
}

export function deserializeDoc(json: string): CrdtDoc {
	const data = JSON.parse(json);
	if (!data || typeof data !== 'object' || typeof data.s !== 'string'
		|| typeof data.c !== 'number' || !Array.isArray(data.a)) {
		throw new Error('invalid CRDT document');
	}
	return {
		site: data.s,
		clock: data.c,
		atoms: data.a.map((raw: any) => {
			const after = raw[2];
			return {
				id: { c: Number(raw[0]), s: String(raw[1]) },
				after: after ? { c: Number(after[0]), s: String(after[1]) } : null,
				text: String(raw[3]),
				deleted: Boolean(raw[4]),
			};
		}),
	};
}
