// Conformance of index-db.ts to docs/formal/history/HistoryIndex.tla: the invariants of the model checked on the real code.
// (a) every source entry up to the published cursor is in the index exactly once;
// (b) the cursor commits with its batch: a failed batch leaves neither documents nor cursor;
// (v) another extraction version rebuilds in staging; search reads the old generation whole until the swap;
// (g) an entry committed after one with a larger id: the id cursor passes it, the commit_seq watermark sweep (every K
//     calls, on the swap, at the end of buildAll) finds it; a batch read before another process swept is dropped.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import fc from "fast-check";
import { type CursorRow, HistoryIndex, SWEEP_EVERY } from "../../src/plugins/history/index-db.ts";
import { EXTRACT_VERSION } from "../../src/plugins/history/project.ts";
import { search } from "../../src/plugins/history/search.ts";
import { check } from "../helpers/property.ts";
import { append, ENTRIES, type Fixture, makeSource, rowOf } from "./fixture.ts";

const OLD = EXTRACT_VERSION + 100;
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const done of cleanups.splice(0).reverse()) done();
});
function source(count?: number): Fixture {
	const fx = makeSource(count);
	cleanups.push(() => {
		fx.db.close();
		fx.cleanup();
	});
	return fx;
}
function index(fx: Fixture): HistoryIndex {
	const ix = HistoryIndex.open(fx.index, fx.source);
	cleanups.push(() => ix.close());
	return ix;
}

type Key = { e: number; p: string };
const keyText = (k: Key) => `${k.e}:${k.p}`;
const docKeys = (db: DatabaseSync, suffix = ""): string[] =>
	(db.prepare(`select entry_id e, part p from docs${suffix} order by entry_id, part`).all() as Key[]).map(keyText);
const count = (db: DatabaseSync, table: string) =>
	(db.prepare(`select count(*) n from ${table}`).get() as { n: number }).n;
const versions = (db: DatabaseSync, suffix = "") =>
	(db.prepare(`select distinct extract_version v from docs${suffix}`).all() as { v: number }[]).map((r) => r.v);

/** The documents a clean build of the whole fixture holds: the reference for every other state. */
const REFERENCE: Key[] = (() => {
	const fx = makeSource();
	const ix = HistoryIndex.open(fx.index, fx.source);
	ix.buildAll();
	const keys = ix.db.prepare("select entry_id e, part p from docs order by entry_id, part").all() as Key[];
	ix.close();
	fx.db.close();
	fx.cleanup();
	return keys;
})();
const expectedUpTo = (cursor: number) => REFERENCE.filter((k) => k.e <= cursor).map(keyText);

/** (a), (b) and one version per generation, on the published generation. Returns its cursor row. */
function assertPublished(ix: HistoryIndex): CursorRow {
	const { main } = ix.generations();
	assert.ok(main, "the published generation always exists");
	assert.deepEqual(docKeys(ix.db), expectedUpTo(main.c), "(a) exactly the entries up to the cursor");
	assert.equal(count(ix.db, "docs_fts"), count(ix.db, "docs"), "(a) one FTS row per document");
	for (const v of versions(ix.db)) assert.equal(v, main.v, "(v) one extraction version per generation");
	return main;
}

/** Marks the published generation as built by another extraction version: what a deploy of new code meets. */
function ageGeneration(ix: HistoryIndex): void {
	ix.db.exec(`update cursor set extract_version = ${OLD}; update docs set extract_version = ${OLD};`);
}

/** Makes the entry `at` places after `from` unreadable: the projection throws after `at` records of the batch. */
function breakEntry(fx: Fixture, from: number, at: number): number | undefined {
	const row = fx.db.prepare("select id from entries where id > ? order by id limit 1 offset ?").get(from, at) as
		| { id: number }
		| undefined;
	if (row !== undefined) fx.db.prepare("update entries set record = ? where id = ?").run('{"kind":"pi.user"', row.id);
	return row?.id;
}
const repairEntry = (fx: Fixture, id: number) =>
	fx.db.prepare("update entries set record = ? where id = ?").run(rowOf(id).record, id);

test("C-fail-mid-batch: an exception after N records leaves nothing; the retry stores each entry once", () => {
	const fx = source();
	const ix = index(fx);
	ix.catchUp(4);
	const before = { cursor: ix.cursor(), docs: docKeys(ix.db), fts: count(ix.db, "docs_fts") };
	const broken = breakEntry(fx, before.cursor, 3);
	assert.ok(broken !== undefined);
	assert.throws(() => ix.catchUp(6), "the fourth record of the batch throws");
	assert.deepEqual(
		{ cursor: ix.cursor(), docs: docKeys(ix.db), fts: count(ix.db, "docs_fts") },
		before,
		"(b) rollback: neither the first three records nor the cursor",
	);
	repairEntry(fx, broken);
	ix.catchUp(6);
	assertPublished(ix);
	ix.buildAll(3);
	assert.equal(assertPublished(ix).c, 35);
	assert.deepEqual(docKeys(ix.db), expectedUpTo(35));
});

test("C-retry: a batch read again, by the same or a second process, inserts nothing twice", () => {
	const fx = source();
	const a = index(fx);
	const b = index(fx);
	a.catchUp(5);
	b.db.prepare("update cursor set last_entry_id = 0").run();
	b.catchUp(5);
	assertPublished(b);
	a.buildAll(4);
	b.buildAll(7);
	assert.equal(assertPublished(a).c, 35);
	assert.equal(count(a.db, "exact"), count(index(fx).db, "exact"));
});

/** Runs `between` once, after `ix` has read its source rows and before its index transaction: the TLC interleaving. */
function interleave(ix: HistoryIndex, between: () => void): void {
	const source = ix.source as unknown as { prepare: (sql: string) => { all: (...a: unknown[]) => unknown } };
	const prepare = source.prepare.bind(ix.source);
	let armed = true;
	source.prepare = (sql: string) => {
		const statement = prepare(sql);
		if (!armed || !sql.includes("from entries where id >")) return statement;
		return {
			all: (...args: unknown[]) => {
				const rows = statement.all(...args);
				armed = false;
				between();
				return rows;
			},
		};
	};
}

test("C-interleave-stale: a process whose batch is older commits after another; no duplicate, no step back", () => {
	const fx = source();
	const a = index(fx);
	const b = index(fx);
	b.catchUp(0); // b's first call sweeps now: the batch of a below is stale, not read before a sweep (C-interleave-sweep)
	interleave(a, () => b.buildAll(5));
	const step = a.catchUp(2);
	assert.equal(step.entries, 2, "a stored its stale batch");
	assert.equal(a.cursor(), 35, "max(cursor, last): the older batch does not move the cursor back");
	assertPublished(a);
});

test("C-interleave-swap: a staging batch read before another process swapped generations is dropped", () => {
	const fx = source();
	const first = index(fx);
	first.buildAll();
	ageGeneration(first);
	const a = index(fx);
	const b = index(fx);
	a.catchUp(4);
	interleave(a, () => b.buildAll(50));
	assert.deepEqual(a.catchUp(4).entries, 0, "the target changed under it: rollback");
	const main = assertPublished(a);
	assert.deepEqual([main.v, main.c, a.generations().next], [EXTRACT_VERSION, 35, undefined]);
});

test("C-interleave-restage: a staging batch read before another version replaced staging is dropped", () => {
	const fx = source();
	const first = index(fx);
	first.buildAll();
	ageGeneration(first);
	const a = index(fx);
	const b = index(fx);
	a.catchUp(4);
	interleave(a, () => {
		// a process of yet another version took staging; then one of this version made it again, from zero
		a.db.exec(`update cursor_next set extract_version = ${OLD + 1}`);
		b.catchUp(1);
	});
	assert.equal(a.catchUp(4).entries, 0, "staging is another generation now: rollback");
	const next = a.generations().next;
	assert.deepEqual([next?.g, next?.v], [3, EXTRACT_VERSION]);
	assert.deepEqual(docKeys(a.db, "_next"), expectedUpTo(next?.c ?? -1), "(b) staging holds what its cursor says");
	b.buildAll(5);
	assertPublished(b);
});

test("C-version-live: a new extraction version rebuilds aside; search reads the old generation until the swap", () => {
	const fx = source(10);
	const old = index(fx);
	old.buildAll();
	ageGeneration(old);
	const oldDocs = docKeys(old.db);
	old.close();

	const ix = index(fx);
	const reader = new DatabaseSync(fx.index, { readOnly: true }); // another process searching
	cleanups.push(() => reader.close());
	const gens = ix.generations();
	assert.deepEqual([gens.main?.v, gens.main?.c, gens.next?.v, gens.next?.c], [OLD, 26, EXTRACT_VERSION, 0]);
	let steps = 0;
	for (;;) {
		const main = ix.generations().main;
		if (main?.v === EXTRACT_VERSION) break;
		assert.equal(main?.c, 26, "the old cursor stays");
		assert.deepEqual(docKeys(ix.db), oldDocs, "(v) the old generation is read whole");
		assert.deepEqual(versions(reader), [OLD], "another reader sees only the old generation");
		assert.equal(search(ix, { query: "диск" }).status, "hits");
		reader.exec("begin");
		const held = count(reader, "docs");
		ix.catchUp(4);
		steps++;
		assert.equal(count(reader, "docs"), held, "a read transaction keeps its snapshot through the swap");
		reader.exec("commit");
		if (steps === 2) append(fx.db, 10, ENTRIES.length); // the source keeps growing during the rebuild
	}
	assert.ok(steps >= 4, "the rebuild took several calls");
	const after = ix.generations();
	assert.equal(after.next, undefined, "staging is gone");
	assert.deepEqual([after.main?.g, after.main?.c], [2, 35]);
	assert.deepEqual(docKeys(ix.db), expectedUpTo(35));
	assertPublished(ix);
	assert.deepEqual(versions(reader), [EXTRACT_VERSION]);
	assert.equal(search(ix, { query: "емкость диска" }).hits[0]?.entryId, 20);
	assert.equal(ix.setting("tokenizer"), "unicode61 remove_diacritics 2");
});

test("C-version-resume: a rebuild interrupted by a crash continues in the same staging", () => {
	const fx = source();
	const first = index(fx);
	first.buildAll();
	ageGeneration(first);
	first.close();
	const a = index(fx);
	a.catchUp(4);
	const staged = a.generations().next;
	a.close(); // the process dies between batches
	const b = index(fx);
	assert.deepEqual(b.generations().next, staged, "the same generation and cursor");
	b.buildAll(4);
	assert.deepEqual([b.generations().main?.g, b.generations().main?.v], [2, EXTRACT_VERSION]);
	assertPublished(b);
});

type Step =
	| { t: "append"; n: number }
	| { t: "catch"; proc: 0 | 1; batch: number }
	| { t: "fail"; proc: 0 | 1; batch: number; at: number }
	| { t: "bump" }
	| { t: "reopen"; proc: 0 | 1 };
type World = { fx: Fixture; ixs: HistoryIndex[]; appended: number };

/** A batch that throws after `at` records: nothing of it stays. */
function failingBatch(w: World, ix: HistoryIndex, batch: number, at: number): void {
	if (at >= batch) return;
	const g = ix.generations();
	const from = (g.main?.v === EXTRACT_VERSION ? g.main.c : g.next?.c) ?? 0;
	const before = docKeys(ix.db);
	const broken = breakEntry(w.fx, from, at);
	if (broken === undefined) return;
	assert.throws(() => ix.catchUp(batch));
	assert.deepEqual(docKeys(ix.db), before, "(b) a failed batch leaves nothing");
	repairEntry(w.fx, broken);
}

function apply(w: World, s: Step): void {
	if (s.t === "append") {
		const to = Math.min(ENTRIES.length, w.appended + s.n);
		append(w.fx.db, w.appended, to);
		w.appended = to;
	} else if (s.t === "bump") {
		const ix = w.ixs[0] as HistoryIndex;
		if (ix.generations().main?.v === EXTRACT_VERSION) ageGeneration(ix);
	} else if (s.t === "reopen") {
		w.ixs[s.proc]?.close();
		w.ixs[s.proc] = HistoryIndex.open(w.fx.index, w.fx.source);
	} else if (s.t === "catch") (w.ixs[s.proc] as HistoryIndex).catchUp(s.batch);
	else failingBatch(w, w.ixs[s.proc] as HistoryIndex, s.batch, s.at);
}

/** Every step keeps (a), (b), (v); the published cursor never goes back; the end state is a clean build. */
function run(initial: number, steps: readonly Step[]): boolean {
	const fx = makeSource(initial);
	const w: World = {
		fx,
		ixs: [HistoryIndex.open(fx.index, fx.source), HistoryIndex.open(fx.index, fx.source)],
		appended: initial,
	};
	try {
		let last = assertPublished(w.ixs[0] as HistoryIndex);
		for (const s of steps) {
			apply(w, s);
			const main = assertPublished(w.ixs[0] as HistoryIndex);
			assert.ok(main.c >= last.c, "(v) the published cursor never goes back, across a swap neither");
			last = main;
		}
		append(fx.db, w.appended, ENTRIES.length);
		for (const ix of w.ixs) ix.buildAll(5);
		const end = assertPublished(w.ixs[0] as HistoryIndex);
		assert.deepEqual([end.v, end.c, w.ixs[0]?.generations().next], [EXTRACT_VERSION, 35, undefined]);
		return true;
	} finally {
		for (const ix of w.ixs) ix.close();
		fx.db.close();
		fx.cleanup();
	}
}

test("C-model: random appends, batches, failures, two processes and a version change keep (a), (b), (v)", (t) => {
	const proc = fc.constantFrom<0 | 1>(0, 1);
	const step: fc.Arbitrary<Step> = fc.oneof(
		fc.record({ t: fc.constant("append" as const), n: fc.integer({ min: 1, max: 5 }) }),
		fc.record({ t: fc.constant("catch" as const), proc, batch: fc.integer({ min: 1, max: 6 }) }),
		fc.record({
			t: fc.constant("fail" as const),
			proc,
			batch: fc.integer({ min: 2, max: 6 }),
			at: fc.integer({ min: 0, max: 4 }),
		}),
		fc.record({ t: fc.constant("bump" as const) }),
		fc.record({ t: fc.constant("reopen" as const), proc }),
	);
	const world = fc.tuple(fc.integer({ min: 0, max: 6 }), fc.array(step, { maxLength: 30 }));
	check(t, world, ([initial, steps]) => run(initial, steps), 150);
});

/** Commits fixture entry `id` into the source with commit_seq `seq`, whatever the order of ids. */
function commit(fx: Fixture, id: number, seq: number, record = rowOf(id).record): void {
	fx.db.prepare("insert into entries values (?, ?, null, ?, ?)").run(id, rowOf(id).conversationId, seq, record);
}
const keysOf = (keys: readonly string[], id: number) => keys.filter((k) => k.startsWith(`${id}:`));
const watermark = (ix: HistoryIndex) => ix.watermark();

test("C-late-commit (g): an entry committed after one with a larger id is found by the sweep within K calls, once", () => {
	const fx = source(0);
	const ix = index(fx);
	commit(fx, 13, 1); // id 13 commits first
	ix.catchUp(); // the first call of a process sweeps
	assert.equal(ix.cursor(), 13);
	commit(fx, 11, 2); // id 11, minted earlier, commits second: the id cursor has passed it
	for (let call = 1; call < SWEEP_EVERY; call++) ix.catchUp();
	assert.deepEqual(keysOf(docKeys(ix.db), 11), [], "between sweeps the late entry may wait (known lag)");
	ix.catchUp(); // the K-th call sweeps
	const want = keysOf(expectedUpTo(11), 11);
	assert.ok(want.length > 0);
	assert.deepEqual(keysOf(docKeys(ix.db), 11), want, "entry 11 is lost");
	assert.equal(count(ix.db, "docs_fts"), count(ix.db, "docs"), "one FTS row per document");
	assert.equal(watermark(ix), 2, "the watermark is the max commit_seq read");
	for (let call = 0; call < 2 * SWEEP_EVERY; call++) ix.catchUp();
	assert.deepEqual(keysOf(docKeys(ix.db), 11), want, "later sweeps insert nothing twice");
});

test("C-late-commit-swap (g): the swap always sweeps; a late entry under the staging cursor is published", () => {
	const fx = source(0);
	commit(fx, 10, 1);
	const first = index(fx);
	first.buildAll();
	ageGeneration(first);
	first.close();
	commit(fx, 13, 1_000); // after the old build; id 11 is still in flight
	const ix = HistoryIndex.open(fx.index, fx.source, { sweepEvery: 1_000 });
	cleanups.push(() => ix.close());
	ix.catchUp(1); // call 0 sweeps staging at cursor 10
	interleave(ix, () => commit(fx, 11, 1_001)); // after the last staging read, before its transaction
	ix.catchUp(50); // reads {13}, reaches the end: this call swaps, and the swap sweeps (not a K-th call)
	const main = ix.generations().main;
	assert.deepEqual([main?.v, main?.c, ix.watermark()], [EXTRACT_VERSION, 13, 1_001]);
	assert.deepEqual(keysOf(docKeys(ix.db), 11), keysOf(expectedUpTo(11), 11), "entry 11 is lost by the swap");
});

test("C-interleave-sweep (g): a batch read before another process swept is dropped; nothing is lost", () => {
	const fx = source(0);
	const a = index(fx);
	const b = index(fx);
	commit(fx, 10, 1);
	commit(fx, 13, 2); // id 11 is in flight
	interleave(a, () => {
		commit(fx, 11, 3);
		b.catchUp(1); // reads {10}, sweeps up to id 10: the watermark passes seq 3, id 11 is above its cursor
	});
	assert.equal(a.catchUp(2).entries, 0, "a read {10, 13} before the sweep: rollback");
	a.catchUp(10);
	assert.equal(a.cursor(), 13);
	assert.deepEqual(keysOf(docKeys(a.db), 11), keysOf(expectedUpTo(11), 11), "entry 11 is lost");
});

test("C-fail-mid-sweep (g): an exception while the sweep projects an entry leaves the watermark; the retry finds it", () => {
	const fx = source(0);
	const ix = HistoryIndex.open(fx.index, fx.source, { sweepEvery: 1 });
	cleanups.push(() => ix.close());
	commit(fx, 13, 1);
	ix.catchUp();
	commit(fx, 11, 2, '{"kind":"pi.user"');
	const before = { docs: docKeys(ix.db), w: watermark(ix) };
	assert.throws(() => ix.catchUp(), "the late entry does not parse");
	assert.deepEqual({ docs: docKeys(ix.db), w: watermark(ix) }, before, "rollback: no watermark without its entries");
	repairEntry(fx, 11);
	ix.catchUp();
	assert.deepEqual(keysOf(docKeys(ix.db), 11), keysOf(expectedUpTo(11), 11), "entry 11 is lost");
	assert.equal(watermark(ix), 2);
});
