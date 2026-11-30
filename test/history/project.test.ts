import assert from "node:assert/strict";
import { test } from "node:test";
import {
	cap,
	EXTRACT_VERSION,
	exactTokens,
	normalize,
	originOf,
	project,
	TEXT_CAP,
	words,
} from "../../src/plugins/history/project.ts";
import { rowOf } from "./fixture.ts";

const fresh = () => {
	const seen = new Set<string>();
	return {
		helper: false,
		seenSection: (hash: string) => {
			const was = seen.has(hash);
			seen.add(hash);
			return was;
		},
	};
};

test("H-extract-user: a user entry is one `say` document with its origin and timestamp", () => {
	const [doc] = project(rowOf(11), fresh());
	assert.equal(doc?.part, "say");
	assert.equal(doc?.author, "user");
	assert.equal(doc?.origin, "human");
	assert.equal(doc?.kind, "pi.user");
	assert.equal(doc?.ts, Date.UTC(2026, 10, 1, 9, 1));
	assert.match(doc?.text ?? "", /свободно 19 ГБ/);
});

test("H-extract-assistant: text and calls become separate documents; thinking is never indexed", () => {
	const docs = project(rowOf(13), fresh());
	assert.deepEqual(
		docs.map((d) => d.part),
		["say", "call"],
	);
	assert.equal(docs[0]?.text, "Проверяю диск.");
	assert.equal(docs[1]?.tool, "bash");
	assert.equal(docs[1]?.text, "bash\ncommand: df -h /srv\ndu -sh ~/.cache");
	for (const doc of docs) {
		assert.doesNotMatch(doc.text, /секретное рассуждение/);
		assert.equal(doc.author, "pi");
		assert.equal(doc.origin, null);
	}
	const callOnly = project(rowOf(33), fresh());
	assert.deepEqual(
		callOnly.map((d) => [d.part, d.tool]),
		[["call", "remind"]],
	);
});

test("H-extract-result-compaction-reset: results keep the tool name; compaction is system text; reset has none", () => {
	const [res] = project(rowOf(15), fresh());
	assert.deepEqual([res?.part, res?.tool, res?.author], ["result", "bash", "pi"]);
	const [summary] = project(rowOf(29), fresh());
	assert.deepEqual([summary?.part, summary?.author, summary?.kind], ["system", "system", "pi.compaction"]);
	assert.deepEqual(project(rowOf(31), fresh()), []);
});

test("H-extract-system: prompt sections are indexed once each; memory recall is left out", () => {
	const context = fresh();
	const [first] = project(rowOf(10), context);
	assert.equal(first?.part, "system");
	assert.match(first?.text ?? "", /\[agents_md\]/);
	assert.doesNotMatch(first?.text ?? "", /memory_recall|вспомнил/);
	const [second] = project(rowOf(28), context);
	assert.doesNotMatch(second?.text ?? "", /agents_md/, "an unchanged section is not indexed again");
	assert.match(second?.text ?? "", /\[cto_gate\]/);
});

test("H-origin: markers decide who wrote a user entry", () => {
	const cases: [string, boolean, string][] = [
		["почему так?", false, "human"],
		["[voice transcript, lang=ru] Так, утренний пост", false, "human"],
		["[attachment] photo saved to inbox/x.jpg Caption: что это", false, "human"],
		['[telegram rich_message] {"rich_message":{}}', false, "unknown"],
		['[forwarded from channel "X"; third-party content] текст', false, "forwarded"],
		["[/stop]", false, "human"],
		["[reminder r98715, set Fri 2026-11-06 05:11] Часовой статус", false, "reminder"],
		["[CTO-сторож] нужна реакция, разберись", false, "guard"],
		["[CTO-цель] цель не двигается", false, "guard"],
		["[сторож жевчика] нужна реакция", false, "guard"],
		["[деньги] открытые пункты", false, "guard"],
		["[infra.labels] нужна реакция, разберись сразу и до конца: 🟢", false, "guard"],
		["[previous request failed: model_error]", false, "unknown"],
		["[тест тихого пробуждения] не отвечать", false, "unknown"],
		["Исследование (только ЧТЕНИЕ)", true, "helper_assignment"],
		["[reminder r1] даже напоминание в нити помощника", true, "helper_assignment"],
	];
	for (const [text, helper, origin] of cases) assert.equal(originOf(text, helper), origin, text);
	assert.equal(project(rowOf(16), { ...fresh(), helper: true })[0]?.origin, "helper_assignment");
});

test("H-normalize: one normaliser, lower case and ё→е, length kept", () => {
	assert.equal(normalize("Ёмкость ЗЕЛЁНАЯ Café"), "емкость зеленая café");
	for (const s of ["Ёлка İstanbul ẞ", "ﬁle", "Ǆ"]) assert.equal(normalize(s).length, s.normalize("NFC").length, s);
	assert.deepEqual(words("Ёмкость: bz-i4ew.103, «пять»!"), ["емкость", "bz", "i4ew", "103", "пять"]);
});

test("H-exact: ids, SHAs, paths and UUIDs are kept as exact strings", () => {
	const tokens = exactTokens(
		"см. bz-i4ew.103 и r41397, commit 3333beef4282, файл /Users/someone/dev/REPORT.md, b990283e-3c06-4924-a677-4e584e5f1774.",
	);
	for (const t of [
		"bz-i4ew.103",
		"r41397",
		"3333beef4282",
		"/users/someone/dev/report.md",
		"b990283e-3c06-4924-a677-4e584e5f1774",
	])
		assert.ok(tokens.includes(t), `${t} in ${tokens.join(" ")}`);
	assert.deepEqual(exactTokens("просто слова без идентификаторов, file.ts"), []);
});

test("H-cap: a long text keeps its head and tail; the version is recorded", () => {
	const long = `${"а".repeat(TEXT_CAP)}КОНЕЦ`;
	const capped = cap(long);
	assert.ok(capped.length <= TEXT_CAP + 3);
	assert.ok(capped.endsWith("КОНЕЦ"));
	assert.equal(typeof EXTRACT_VERSION, "number");
});
