import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import fc from "fast-check";
import { HistoryIndex } from "../../src/plugins/history/index-db.ts";
import { EXTRACT_VERSION } from "../../src/plugins/history/project.ts";
import { DEFAULT_SETTINGS, matchExpressions, render, search } from "../../src/plugins/history/search.ts";
import { check } from "../helpers/property.ts";
import { append, ENTRIES, type Fixture, makeSource } from "./fixture.ts";

const open: { fx: Fixture; ix?: HistoryIndex }[] = [];
afterEach(() => {
	for (const { fx, ix } of open.splice(0)) {
		ix?.close();
		fx.db.close();
		fx.cleanup();
	}
});
function setup(count?: number) {
	const fx = makeSource(count);
	const ix = HistoryIndex.open(fx.index, fx.source);
	open.push({ fx, ix });
	return { fx, ix };
}
const docCount = (ix: HistoryIndex) => (ix.db.prepare("select count(*) n from docs").get() as { n: number }).n;
const ftsCount = (ix: HistoryIndex, q: string) =>
	(ix.db.prepare("select count(*) n from docs_fts where docs_fts match ?").get(q) as { n: number }).n;

test("H-index-source-readonly: the source is opened read-only; the index is its own file", () => {
	const { fx, ix } = setup();
	assert.throws(() => ix.source.exec("create table x(y)"), /readonly/i);
	assert.notEqual(fx.index, fx.source);
	assert.equal(ix.setting("tokenizer"), "unicode61 remove_diacritics 2");
});

test("H-index-batches: catch-up reads at most a batch; cursor and documents commit together", () => {
	const { ix } = setup();
	const first = ix.catchUp(5);
	assert.deepEqual([first.entries, first.cursor], [5, 16]);
	assert.deepEqual(ix.coverage(), { cursor: 16, lag: ENTRIES.length - 5 });
	const before = docCount(ix);
	ix.buildAll(4);
	assert.deepEqual(ix.coverage(), { cursor: 35, lag: 0 });
	assert.ok(docCount(ix) > before);
	assert.deepEqual(ix.catchUp(), { entries: 0, docs: 0, cursor: 35 });
});

test("H-index-idempotent: re-reading a committed batch inserts nothing twice", () => {
	const { ix } = setup();
	ix.buildAll();
	const docs = docCount(ix);
	const fts = ftsCount(ix, '"диск"');
	ix.db.prepare("update cursor set last_entry_id = 0").run();
	ix.buildAll();
	assert.equal(docCount(ix), docs);
	assert.equal(ftsCount(ix, '"диск"'), fts);
});

test("H-index-rollback: a batch that fails leaves neither documents nor cursor behind", () => {
	const { fx, ix } = setup();
	fx.db.prepare("insert into entries values (36, 3, null, 1, ?)").run('{"kind":"pi.user","model":[{"content":"x"');
	assert.throws(() => ix.catchUp(100));
	assert.equal(ix.cursor(), 0);
	assert.equal(docCount(ix), 0);
});

test("H-index-version: another extraction version rebuilds aside and swaps in when caught up", () => {
	const { fx, ix } = setup();
	ix.buildAll();
	const docs = docCount(ix);
	ix.db.prepare("update cursor set extract_version = ?").run(EXTRACT_VERSION + 100);
	ix.close();
	const again = HistoryIndex.open(fx.index, fx.source);
	open.push({ fx: { ...fx, db: new DatabaseSync(":memory:"), cleanup: () => {} }, ix: again });
	assert.equal(again.cursor(), 35, "search keeps the old generation");
	assert.equal(docCount(again), docs);
	assert.deepEqual(again.generations().next, { g: 2, v: EXTRACT_VERSION, c: 0 });
	again.buildAll();
	assert.equal(again.cursor(), 35);
	assert.equal(docCount(again), docs);
	assert.deepEqual(again.generations(), { main: { g: 2, v: EXTRACT_VERSION, c: 35 }, next: undefined });
});

test("H-search-states: hits, no matches, index behind, error are told apart", () => {
	const { fx, ix } = setup(5);
	ix.buildAll();
	const hit = search(ix, { query: "прибрался за собой" });
	assert.equal(hit.status, "hits");
	assert.equal(hit.hits[0]?.entryId, 11);
	assert.match(render(ix, { query: "x" }, hit), /покрытие: индекс до #16, хвост покрыт/);
	const none = search(ix, { query: "зюзюбрик" });
	assert.equal(none.status, "none");
	assert.match(render(ix, { query: "зюзюбрик" }, none), /совпадений нет/);
	append(fx.db, 5, ENTRIES.length);
	const behind = search(ix, { query: "зюзюбрик" });
	assert.equal(behind.status, "partial");
	assert.match(render(ix, { query: "зюзюбрик" }, behind), /хвост не покрыт: \d+ записей/);
	ix.db.exec("drop table docs_fts");
	const broken = search(ix, { query: "диск" });
	assert.equal(broken.status, "error");
	assert.match(render(ix, { query: "диск" }, broken), /^ошибка: /m);
});

test("H-search-ranking: exact ids, ё→е, modes, authors and dedup", () => {
	const { ix } = setup();
	ix.buildAll();
	assert.equal(search(ix, { query: "#26" }).hits[0]?.match, "id");
	assert.equal(search(ix, { query: "#26" }).hits[0]?.entryId, 26);
	const yo = search(ix, { query: "емкость диска" });
	assert.equal(yo.hits[0]?.entryId, 20, "ё in the text, е in the query");
	assert.equal(search(ix, { query: "ЁМКОСТЬ" }).hits[0]?.entryId, 20);
	const ident = search(ix, { query: "r41397", mode: "work" });
	assert.deepEqual(ident.hits.map((h) => `${h.entryId}${h.match}`).toSorted(), ["33id", "34id"]);
	assert.equal(search(ix, { query: "r41397", mode: "talk" }).status, "none", "talk leaves tool calls out");
	const human = search(ix, { query: "статус", author: "human" });
	assert.equal(human.hits.length, 0, "a reminder is not the human");
	assert.equal(search(ix, { query: "статус" }).hits[0]?.origin, "reminder");
	const path = search(ix, { query: "/Users/someone/dev/pi-memory/REPORT.md" });
	assert.equal(path.hits[0]?.entryId, 35);
	assert.equal(path.hits[0]?.match, "id");
});

test("H-search-dedup: one text in several rows is one line with a count", () => {
	const { fx, ix } = setup();
	const insert = fx.db.prepare("insert into entries values (?, 3, null, ?, ?)");
	for (const id of [40, 41, 42]) {
		const record = {
			kind: "pi.user",
			model: [{ role: "user", content: "одна и та же цитата про мост", timestamp: id }],
		};
		insert.run(id, id, JSON.stringify(record));
	}
	ix.buildAll();
	const result = search(ix, { query: "цитата про мост" });
	assert.equal(result.hits.length, 1);
	assert.deepEqual(
		result.hits[0]?.same.toSorted(),
		[40, 41, 42].filter((id) => id !== result.hits[0]?.entryId),
	);
	assert.match(render(ix, { query: "цитата" }, result), /та же строка ещё ×2/);
	const raw = search(ix, { query: "цитата про мост" }, { ...DEFAULT_SETTINGS, dedup: false });
	assert.equal(raw.hits.length, 3);
});

test("H-match-escape: no query text reaches MATCH syntax", () => {
	const { ix } = setup();
	ix.buildAll();
	for (const q of [
		'"',
		'foo" OR "bar',
		"NEAR(a b)",
		"a AND",
		"col:x",
		"-x",
		"*",
		"^start",
		"bz-i4ew.103",
		"a + b",
		"(",
		"'",
	])
		assert.notEqual(search(ix, { query: q }).status, "error", q);
	assert.deepEqual(
		matchExpressions('диск" OR *', DEFAULT_SETTINGS).map((e) => e.expr),
		['"диск or"', '"диск" "or"'],
	);
});

test("H-match-escape-property: any string searches without a syntax error", (t) => {
	const { ix } = setup();
	ix.buildAll();
	const text = fc.string({ unit: fc.constantFrom(..."ab Ё\"'*:^()-+.#/NEARORAND диск0".split("")), maxLength: 24 });
	check(t, text, (q) => search(ix, { query: q, mode: "all" }).status !== "error", 200);
});
