import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import { main, runExam } from "../../src/plugins/history/cli.ts";
import { createHistoryExtension, INDEX_FILE } from "../../src/plugins/history/index.ts";
import { HistoryIndex } from "../../src/plugins/history/index-db.ts";
import { openEntry } from "../../src/plugins/history/open.ts";
import { pluginKind } from "../../src/plugins/load.ts";
import { type Fixture, makeSource } from "./fixture.ts";

const fixtures: Fixture[] = [];
const closers: (() => unknown)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0)) await close();
	for (const fx of fixtures.splice(0)) {
		fx.db.close();
		fx.cleanup();
	}
});
function built(): { fx: Fixture; ix: HistoryIndex } {
	const fx = makeSource();
	fixtures.push(fx);
	const ix = HistoryIndex.open(fx.index, fx.source);
	closers.push(() => ix.close());
	ix.buildAll();
	return { fx, ix };
}
const ids = (text: string, section: string) =>
	[...(text.split(`${section}:\n`)[1]?.split(/\n(?:до|после):/)[0] ?? "").matchAll(/^#(\d+)/gm)].map((m) =>
		Number(m[1]),
	);

test("H-open-neighbours: rows of the same conversation in order, not id±N", () => {
	const { ix } = built();
	const text = openEntry(ix, { id: 15, before: 2, after: 2 });
	assert.match(text, /^#15 · 2026-11-01 14:02 · результат bash · нить 3 · pi.tool-result/);
	assert.match(text, /\/dev\/sda1 80G 61G 19G/);
	assert.deepEqual(ids(text, "до"), [11, 13], "16 and 17 belong to the helper's conversation");
	assert.deepEqual(ids(text, "после"), [20, 24]);
	assert.deepEqual(ids(openEntry(ix, { id: 20, before: 2, after: 0 }), "до"), [13, 15], "not the helper's 16, 17");
	assert.deepEqual(
		ids(openEntry(ix, { id: 27, before: 0, after: 2 }), "после"),
		[29, 31],
		"the prompt entry 28 is left out",
	);
	const last = openEntry(ix, { id: 35, after: 5 });
	assert.match(last, /после: конец разговора/);
	assert.match(openEntry(ix, { id: 99 }), /записи #99 нет/);
});

test("H-open-full: the original in full, thinking left out, calls shown", () => {
	const { ix } = built();
	const text = openEntry(ix, { id: 13, before: 0, after: 0 });
	assert.match(text, /Проверяю диск\./);
	assert.match(text, /→ bash\ncommand: df -h \/srv/);
	assert.doesNotMatch(text, /секретное рассуждение/);
	assert.match(openEntry(ix, { id: 16 }), /нить 1334 \(помощник, задача 1333\) · pi.user/);
	assert.match(openEntry(ix, { id: 16 }), /вход\(helper_assignment\)/);
});

test("H-open-episode: from the run's input to the next input, with the helpers it started", () => {
	const { ix } = built();
	const text = openEntry(ix, { id: 15, episode: true });
	assert.match(text, /эпизод: #11 … #20, записей 4/);
	assert.match(text, /▶ #15/);
	assert.doesNotMatch(text, /#24 ·/);
	assert.match(text, /помощник: нить 1334 \(задача 1333\), первая запись #16/);
});

test("H-plugin: history is a builtin; its tools search and open over the data directory", async () => {
	assert.equal(pluginKind("history"), "builtin");
	const fx = makeSource();
	fixtures.push(fx);
	const extension = createHistoryExtension({ dataDir: fx.dir, onClose: (fn) => closers.push(fn) });
	assert.equal(extension.name, "history");
	const [searchTool, openTool] = extension.tools as ToolRegistration[];
	const run = async (tool: ToolRegistration | undefined, args: object) => {
		const result = await tool?.execute(args as never, {} as ToolExecutionApi, BG);
		return ((result?.output ?? []) as { text: string }[])[0]?.text ?? "";
	};
	const found = await run(searchTool, { query: "прибрался за собой", author: "human" });
	assert.match(found, /^#11 · 2026-11-01 14:01 · Алекс\(human\) · нить 3 · = · почему на сервере/m);
	assert.match(found, /покрытие: индекс до #35, хвост покрыт/);
	assert.equal(fx.index, join(fx.dir, INDEX_FILE));
	assert.match(await run(openTool, { id: 11, after: 1 }), /после:\n#13/);
	assert.match(await run(searchTool, { query: "x", since: "1-2-3" }), /ошибка: .*YYYY-MM-DD/);
});

test("H-exam: scores hit@k, origin, none and a lagging index after one catch-up", () => {
	const { fx } = built();
	const questions = [
		{
			qid: "q1",
			class: "quote",
			query: "прибрался за собой",
			mode: "talk",
			author: "human",
			expect_ids: [11],
			expect_origin: "human",
			cursor_before: null,
		},
		{
			qid: "q2",
			class: "service",
			query: "часовой статус",
			mode: "talk",
			author: "any",
			expect_ids: [24],
			expect_origin: "reminder",
			cursor_before: null,
		},
		{
			qid: "q3",
			class: "ident",
			query: "r41397",
			mode: "work",
			author: "any",
			expect_ids: [33],
			expect_origin: null,
			cursor_before: null,
		},
		{
			qid: "q4",
			class: "none",
			query: "зюзюбрик",
			mode: "all",
			author: "any",
			expect_ids: [],
			expect_origin: null,
			cursor_before: null,
		},
		{
			qid: "q5",
			class: "lag",
			query: "отправь отчёт",
			mode: "talk",
			author: "any",
			expect_ids: [35],
			expect_origin: "human",
			cursor_before: 20,
		},
	] as const;
	const { score, detail } = runExam(fx.index, fx.source, questions);
	assert.equal(score.hit5, 1);
	assert.equal(score.author_acc, 1);
	assert.equal(score.author_acc_all, 1);
	assert.equal(score.none_ok, 1);
	assert.equal(score.none_ok_strict, 1);
	assert.equal(score.lag_ok, 1);
	assert.deepEqual([score.lag_found, score.lag_honest], [1, 0], "found after the catch-up, not excused by the tail");
	assert.equal(detail.find((d) => d.qid === "q5")?.rank, 0, "the catch-up reached the lagging entry");
	assert.equal(score.by_class.quote?.ok, 1);
	const file = join(fx.dir, "exam.json");
	writeFileSync(file, JSON.stringify(questions));
	const printed = JSON.parse(main(["exam", fx.index, fx.source, file])) as Record<string, unknown>;
	for (const key of [
		"hit1",
		"hit5",
		"author_acc",
		"author_acc_all",
		"none_ok",
		"none_ok_strict",
		"lag_ok",
		"lag_found",
		"lag_honest",
		"p50_ms",
		"p95_ms",
		"by_class",
	])
		assert.ok(key in printed, key);
	assert.throws(() => main(["nope"]), /usage:/);
});

test("H-exam-author: author_acc counts only found questions; author_acc_all counts a miss as wrong", () => {
	const { fx } = built();
	const q = (qid: string, query: string, expect_ids: number[], expect_origin: string) => ({
		qid,
		class: "quote",
		query,
		mode: "talk" as const,
		author: "any" as const,
		expect_ids,
		expect_origin,
		cursor_before: null,
	});
	const { score } = runExam(fx.index, fx.source, [
		q("right", "прибрался за собой", [11], "human"),
		q("wrong", "часовой статус", [24], "human"),
		q("missed", "зюзюбрик", [11], "human"),
	]);
	assert.equal(score.hit5, 0.667);
	assert.equal(score.author_acc, 0.5, "right and wrong are found; the miss is not an author error");
	assert.equal(score.author_acc_all, 0.333);
});
