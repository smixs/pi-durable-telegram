import assert from "node:assert/strict";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import { main } from "../../src/plugins/history/cli.ts";
import { createHistoryExtension, thesaurusPath } from "../../src/plugins/history/index.ts";
import { HistoryIndex } from "../../src/plugins/history/index-db.ts";
import {
	DEFAULT_SETTINGS,
	isVariant,
	loadThesaurus,
	parseThesaurus,
	render,
	search,
	variantExpression,
	variantSlots,
	vocabVariants,
} from "../../src/plugins/history/search.ts";
import { type Fixture, MAIN, makeSource } from "./fixture.ts";

const open: { fx: Fixture; ix?: HistoryIndex }[] = [];
const closers: (() => unknown)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0)) await close();
	for (const { fx, ix } of open.splice(0)) {
		ix?.close();
		fx.db.close();
		fx.cleanup();
	}
});

const userRecord = (id: number, content: string) => ({
	kind: "pi.user",
	id,
	conversationId: MAIN,
	model: [{ role: "user", content, timestamp: id }],
});

function withEntries(records: readonly { id: number }[]): Fixture {
	const fx = makeSource();
	const insert = fx.db.prepare("insert into entries values (?, ?, null, ?, ?)");
	for (const r of records) insert.run(r.id, MAIN, r.id * 3, JSON.stringify(r));
	return fx;
}

function indexed(records: readonly { id: number }[]) {
	const fx = withEntries(records);
	const ix = HistoryIndex.open(fx.index, fx.source);
	open.push({ fx, ix });
	ix.buildAll();
	return { fx, ix };
}

// Shaped like pi's memory/thesaurus.md (09.11), names invented.
const THESAURUS = `# Тезаурус
Формат: \`- **Имя** — синонимы/опечатки | что это | где лежит | слова для поиска\`

## Клиенты
- **L&#39;Orangerie** — Лранжери, Лоранжери, Lorangerie, «Оранжери-магазин» (голос: оранжери?) | клиент, перенос базы | вольт | карты
- **Борей** — Boreas/Борей-склад, \`~/dev/boreas\` | склад | — | склад
- **Пустая** — | без синонимов | — | —
- **Проза (тенант)** — магазин на платформе без вертикальной черты.
- **Чек 41447369** — 41447369, зависший чек | черновик | — | —
`;

// The table section of pi's thesaurus (09.11): `| как в тексте (голос/опечатка) | канон |`.
const TABLE = `
## Новые имена и опечатки (25.10.2026)
| Как в тексте (голос/опечатка) | Канон |
|---|---|
| тла, ТейЛ Плюс, TLAP+ | TLA+ |
| ora, Ора, Oracle | сервер ora (Oracle ARM, США): 🟥 РОЛЬ — стенд проверок shopx и ещё много слов |
| Морента | Morento |
| Лонгрид | |
`;

test("H-variant-rules: ≥5 letters shared, ≤3 letters apart, ≥70 % of the length; numbers never", () => {
	assert.ok(isVariant("сессии", "сессию"));
	assert.ok(isVariant("сессии", "сессия"));
	assert.ok(isVariant("переноса", "перенос"));
	assert.ok(!isVariant("деньги", "денег"), "PLAN §3.5: cutting letters is not morphology");
	assert.ok(!isVariant("сессии", "сессии"), "the word itself is no variant");
	assert.ok(!isVariant("мост", "мосты"), "under five letters shared");
	assert.ok(!isVariant("перенос", "переносимость"), "more than three letters past the shared start");
	assert.ok(!isVariant("сессии", "сессиями"), "5 of 8 letters shared: under 70 %");
});

test("H-variant-vocab: other forms come from the index's own words; the index file is not changed", () => {
	const { ix } = indexed([
		userRecord(50, "закрыл сессию вчера"),
		userRecord(51, "сессиями занимается помощник"),
		userRecord(52, "сессионный ключ лежит в файле"),
		userRecord(54, "новая сессия открыта"),
	]);
	const before = ix.db.prepare("select name from sqlite_master order by name").all();
	assert.deepEqual(vocabVariants(ix, "сессии").toSorted(), ["сессию", "сессия"]);
	assert.deepEqual(vocabVariants(ix, "12345"), [], "numbers are exact only");
	assert.deepEqual(vocabVariants(ix, "сесс"), [], "short words get none");
	assert.deepEqual(ix.db.prepare("select name from sqlite_master order by name").all(), before);
});

test("H-variant-level: ~ rows sit below exact ones, are read on their own and merged", () => {
	const { ix } = indexed([
		userRecord(50, "закрыл сессию вчера после переноса"),
		userRecord(53, "закрыл сессии вчера после переноса"),
	]);
	const both = search(ix, { query: "закрыл сессии вчера" });
	assert.equal(both.status, "hits");
	assert.deepEqual(
		both.hits.map((h) => [h.entryId, h.match]),
		[
			[53, "="],
			[50, "~"],
		],
		"the exact row first, the variant row still there",
	);
	const only = search(ix, { query: "закрыла сессией вчера" }, { ...DEFAULT_SETTINGS, partial: false });
	assert.equal(only.status, "weak");
	assert.ok(only.hits.every((h) => h.match === "~"));
	assert.match(
		render(ix, { query: "закрыла сессией вчера" }, only),
		/точных совпадений нет; другие формы слов или написания имён \(~\):\n#5[03] .* ~ /,
	);
	const off = search(ix, { query: "закрыла сессией вчера" }, { ...DEFAULT_SETTINGS, partial: false, variants: false });
	assert.equal(off.status, "none", "--settings variants:false is the level before");
});

test("H-variant-exact: numbers and identifiers stay exact inside the ~ level", () => {
	const { ix } = indexed([
		userRecord(50, "закрыл сессию 1293 по задаче bz-i4ew.103"),
		userRecord(51, "закрыл сессию 1294 по задаче bz-i4ew.104"),
		userRecord(55, "заказ 1203456 оплачен"),
	]);
	assert.deepEqual(vocabVariants(ix, "120345"), [], "a long number has no variant: 1203456 is another number");
	assert.equal(search(ix, { query: "заказ 120345" }).hits[0]?.match, "≈", "never a ~ row for another number");
	const slots = variantSlots("сессии 1293 bz-i4ew.103", DEFAULT_SETTINGS, (w) => vocabVariants(ix, w));
	assert.match(slots.required, /^"bz i4ew 103"/, "the identifier is required whole, as on the other levels");
	assert.deepEqual(
		slots.slots.map((s) => [s.from, s.alternatives.length > 1]),
		[
			["сессии", true],
			["1293", false],
		],
	);
	assert.deepEqual(
		search(ix, { query: "сессии 1293" }).hits.map((h) => [h.entryId, h.match]),
		[[50, "~"]],
		"1294 is not a variant of 1293",
	);
	const withId = search(ix, { query: "сессии bz-i4ew.103" }).hits;
	assert.equal(withId[0]?.entryId, 50);
	assert.ok(!withId.some((h) => h.entryId === 51), "bz-i4ew.104 is not bz-i4ew.103");
});

test("H-thesaurus-parse: name and spellings before the first |, no notes, no prose lines", () => {
	const t = parseThesaurus(THESAURUS);
	assert.deepEqual(t.groups, [
		["l orangerie", "l 39 orangerie", "лранжери", "лоранжери", "lorangerie", "оранжери магазин"],
		["борей", "boreas", "борей склад"],
		["чек 41447369", "зависший чек"],
	]);
	assert.ok(!t.groups.flat().includes("оранжери"), "the voice note in brackets is not a spelling");
});

test("H-thesaurus-table: rows of the two-column table are groups, the name in the right cell; no header", () => {
	const t = parseThesaurus(THESAURUS + TABLE);
	assert.deepEqual(t.groups.slice(3), [
		["tla", "тла", "тейл плюс", "tlap"],
		["ora", "ора", "oracle"],
		["morento", "морента"],
	]);
	assert.ok(!t.groups.flat().includes("канон"), "the header row is no group");
	assert.ok(!t.groups.flat().some((s) => s.includes("стенд")), "a long description of the name is no spelling");
	const { ix } = indexed([userRecord(50, "тестовый стенд на Oracle уже есть"), userRecord(51, "стенд для склада")]);
	const found = search(ix, { query: "стенд на ора есть" }, DEFAULT_SETTINGS, t);
	assert.deepEqual([found.hits[0]?.entryId, found.hits[0]?.match], [50, "~"], "a voice spelling from the table");
});

// Rows of pi's table (09.11) whose name cell goes on to describe the name.
const DESCRIBED = `
| Как в тексте (голос/опечатка) | Канон |
|---|---|
| ora, Ора, Oracle | сервер ora (Oracle ARM, США): 🟥 РОЛЬ — стенд проверок shopx (решение 24.10); также acme.fun, foobar.com, sop.morento.ai |
| дипсик зарнес | DeepSeek V4.1 max; DeepSeek Harness |
| iom, юнгм | IOM (анкета поставщика), UNGM (реестр ООН) |
`;

test("H-thesaurus-described: a description in a table's name cell gives no spelling; the left cell keeps all", () => {
	const t = parseThesaurus(DESCRIBED);
	assert.deepEqual(t.groups, [
		["ora", "ора", "oracle"],
		["deepseek v4 1 max", "дипсик зарнес"],
		["iom", "юнгм"],
	]);
	for (const s of ["также acme fun", "foobar com", "sop morento ai", "deepseek harness", "ungm"])
		assert.ok(!t.groups.flat().includes(s), `${s}: a piece of the description is no spelling`);
	const { ix } = indexed([userRecord(60, "сервер Oracle опять упал ночью"), userRecord(61, "foobar бот модерации")]);
	const r = search(ix, { query: "foobar.com упал" }, DEFAULT_SETTINGS, t);
	assert.ok(
		!r.hits.some((h) => h.match === "~"),
		`no ~ about ora: ${r.hits.map((h) => h.entryId + h.match).join(" ")}`,
	);
	const ora = search(ix, { query: "Ора упал" }, DEFAULT_SETTINGS, t);
	assert.deepEqual([ora.hits[0]?.entryId, ora.hits[0]?.match], [60, "~"], "the left cell's spellings still count");
});

test("H-thesaurus-search: a name in another spelling is found as ~; off without the file or by settings", () => {
	const { fx, ix } = indexed([
		userRecord(50, "перенос базы L'Orangerie закончили"),
		userRecord(51, "перенос базы склада Boreas отложили"),
	]);
	const thesaurus = parseThesaurus(THESAURUS);
	const found = search(ix, { query: "перенос Лоранжери" }, DEFAULT_SETTINGS, thesaurus);
	const first = (r: { hits: readonly { entryId: number; match: string }[] }) => [r.hits[0]?.entryId, r.hits[0]?.match];
	assert.deepEqual(first(found), [50, "~"]);
	assert.equal(found.status, "weak");
	assert.deepEqual(first(search(ix, { query: "перенос базы борей" }, DEFAULT_SETTINGS, thesaurus)), [51, "~"]);
	const exact = search(ix, { query: "перенос L'Orangerie" }, DEFAULT_SETTINGS, thesaurus);
	assert.deepEqual(first(exact), [50, "="], "the exact spelling stays =");
	const strict = { ...DEFAULT_SETTINGS, partial: false };
	assert.equal(search(ix, { query: "перенос Лоранжери" }, strict).status, "none", "no thesaurus loaded");
	assert.equal(
		search(ix, { query: "перенос Лоранжери" }, { ...strict, thesaurus: false }, thesaurus).status,
		"none",
		"--settings thesaurus:false",
	);
	assert.equal(loadThesaurus(join(fx.dir, "nope.md")), undefined, "a missing file turns the level off");
	const expr = variantExpression("", variantSlots("Лоранжери", strict, () => [], thesaurus).slots);
	assert.equal(
		expr,
		'("лоранжери" OR "l orangerie" OR "l 39 orangerie" OR "лранжери" OR "lorangerie" OR "оранжери магазин")',
	);
});

test("H-apostrophe: a name with ' is found where the corpus keeps it as &#39;; &#39; in the query is an apostrophe", () => {
	const { ix } = indexed([
		userRecord(50, "Отправляй в группу L&#39;Orangerie"),
		userRecord(51, "перенос базы L'Orangerie закончили"),
		userRecord(52, "в 39 строках отчёта буква l"),
	]);
	const thesaurus = parseThesaurus(THESAURUS);
	const found = search(ix, { query: "отправляй Лоранжери" }, DEFAULT_SETTINGS, thesaurus);
	assert.deepEqual(
		[found.hits[0]?.entryId, found.hits[0]?.match],
		[50, "~"],
		"the spelling `l 39 orangerie` finds the text `L&#39;Orangerie`",
	);
	const typed = search(ix, { query: "L&#39;Orangerie закончили" }, DEFAULT_SETTINGS, thesaurus);
	assert.deepEqual(
		[typed.hits[0]?.entryId, typed.hits[0]?.match],
		[51, "="],
		"`L&#39;Orangerie` typed in the query is `L'Orangerie`, not the words `l AND 39`",
	);
	assert.ok(!typed.hits.some((h) => h.entryId === 52));
	assert.deepEqual(
		search(ix, { query: "L&#39;Orangerie" }, DEFAULT_SETTINGS, thesaurus)
			.hits.map((h) => h.entryId)
			.toSorted(),
		[50, 51],
		"both ways the corpus keeps the apostrophe, never the row with 39 and l",
	);
});

test("H-partial-slots: ≈ counts a name by any spelling, a word only as itself; the IDF threshold stays", () => {
	// the other words of the question are common (in 30 rows): only a row with the name has the IDF weight
	const { ix } = indexed([
		userRecord(50, "По картам L'Orangerie пока без правок"),
		userRecord(51, "дела у склада"),
		userRecord(52, "L'Orangerie закрыла смену"),
		...Array.from({ length: 30 }, (_, i) => userRecord(60 + i, `пока без правок по картам, отчёт ${i}`)),
	]);
	const thesaurus = parseThesaurus(THESAURUS);
	const q = "как по картам Лоранжери пока без правок";
	const r = search(ix, { query: q }, DEFAULT_SETTINGS, thesaurus);
	assert.equal(r.status, "weak", "«как» is not in the row: no ~, only ≈");
	assert.deepEqual(
		r.hits.map((h) => [h.entryId, h.match, h.words?.k, h.words?.n]),
		[[50, "≈", 5, 6]],
		"the name counts as found in its other spelling; rows without it stay under minIdf",
	);
	assert.match(render(ix, { query: q }, r), /точных совпадений нет; по части слов \(5 из 6\):\n#50 .* ≈ /);
	const off = search(ix, { query: q }, { ...DEFAULT_SETTINGS, thesaurus: false }, thesaurus);
	assert.equal(off.status, "none", "without the thesaurus the row is under minIdf, as before");
	assert.equal(
		search(ix, { query: "Лоранжери открывает ресторан суши" }, DEFAULT_SETTINGS, thesaurus).status,
		"none",
		"a name alone does not answer a question whose other words appear nowhere",
	);
	assert.deepEqual(
		search(ix, { query: "Лоранжери пока без" }, DEFAULT_SETTINGS, thesaurus).hits.map((h) => [
			h.entryId,
			h.match,
			h.words?.k,
		]),
		[
			[50, "~", undefined],
			[52, "≈", 1],
		],
		"#52 has none of the query's own words: the `≈` MATCH itself takes the spellings",
	);
	assert.equal(
		search(ix, { query: "склады дела отложили" }).status,
		"none",
		"another form of a word («склада») is no `≈` slot: forms belong to `~`",
	);
});

test("H-partial-short-i: a word with «й» weighs by its own df in the ≈ threshold, as FTS5 counts it", () => {
	// FTS5 keeps «й» (remove_diacritics drops only Latin marks): folded to «и», «изменений» would be found nowhere and
	// weigh as the rarest word, so one common word would answer the question (REPORT-3r F8)
	const { ix } = indexed([
		userRecord(50, "зюзюбрик сломался"),
		userRecord(51, "Café на углу"),
		...Array.from({ length: 30 }, (_, i) => userRecord(60 + i, `изменений нет, отчёт ${i}`)),
	]);
	const r = search(ix, { query: "изменений зюзюбрик" });
	assert.deepEqual(
		r.hits.map((h) => [h.entryId, h.match, h.words?.k]),
		[[50, "≈", 1]],
		"the rare word answers; rows with only the common «изменений» stay under minIdf",
	);
	assert.equal(search(ix, { query: "изменений квазар" }).status, "none");
	assert.deepEqual(
		search(ix, { query: "cafe зюзюбрик" })
			.hits.map((h) => [h.entryId, h.words?.k])
			.toSorted(),
		[
			[50, 1],
			[51, 1],
		],
		"a Latin mark is still folded: «Café» in the row is the word cafe",
	);
});

test("H-thesaurus-plugin: the plugin reads <workdir>/memory/thesaurus.md when it opens; the env moves it", async () => {
	const fx = withEntries([userRecord(50, "перенос базы L'Orangerie закончили")]);
	open.push({ fx });
	mkdirSync(join(fx.dir, "memory"));
	writeFileSync(join(fx.dir, "memory", "thesaurus.md"), THESAURUS);
	assert.equal(
		thesaurusPath({ dataDir: fx.dir, onClose: () => {}, workdir: fx.dir, env: {} }),
		join(fx.dir, "memory", "thesaurus.md"),
	);
	assert.equal(
		thesaurusPath({ dataDir: fx.dir, onClose: () => {}, workdir: fx.dir, env: { PI_HISTORY_THESAURUS: "names.md" } }),
		join(fx.dir, "names.md"),
	);
	assert.equal(thesaurusPath({ dataDir: fx.dir, onClose: () => {} }), undefined);
	const extension = createHistoryExtension({
		dataDir: fx.dir,
		workdir: fx.dir,
		env: {},
		onClose: (fn) => closers.push(fn),
	});
	const [searchTool] = extension.tools as ToolRegistration[];
	const result = await searchTool?.execute({ query: "перенос Лоранжери" } as never, {} as ToolExecutionApi, BG);
	const text = ((result?.output ?? []) as { text: string }[])[0]?.text ?? "";
	assert.match(text, /^#50 · .* · ~ · перенос базы L'Orangerie/m);
});

test("H-thesaurus-reread: the plugin reads the thesaurus again when its mtime changes, not on every call", async () => {
	const fx = withEntries([userRecord(50, "перенос базы L'Orangerie закончили")]);
	open.push({ fx });
	mkdirSync(join(fx.dir, "memory"));
	const file = join(fx.dir, "memory", "thesaurus.md");
	const stamp = (seconds: number) => utimesSync(file, seconds, seconds);
	const blank = " ".repeat(Buffer.byteLength(THESAURUS));
	writeFileSync(file, blank);
	stamp(1_000_000);
	const extension = createHistoryExtension({
		dataDir: fx.dir,
		workdir: fx.dir,
		env: {},
		onClose: (fn) => closers.push(fn),
	});
	const [searchTool] = extension.tools as ToolRegistration[];
	const ask = async () => {
		const result = await searchTool?.execute({ query: "перенос Лоранжери" } as never, {} as ToolExecutionApi, BG);
		return ((result?.output ?? []) as { text: string }[])[0]?.text ?? "";
	};
	assert.doesNotMatch(await ask(), /^#50 · .* · ~ /m, "no names in the thesaurus yet");
	writeFileSync(file, THESAURUS);
	stamp(1_000_000);
	assert.doesNotMatch(await ask(), /^#50 · .* · ~ /m, "same mtime and size: the file is not read again");
	writeFileSync(file, THESAURUS);
	stamp(1_000_100);
	assert.match(await ask(), /^#50 · .* · ~ /m, "the sleep cycle wrote the file: the new names work without a restart");
	rmSync(file);
	assert.doesNotMatch(await ask(), /^#50 · .* · ~ /m, "the file is gone: the thesaurus level is off");
});

test("H-thesaurus-cli: --thesaurus for search, a missing file is an error there", () => {
	const fx = withEntries([userRecord(50, "перенос базы L'Orangerie закончили")]);
	open.push({ fx });
	const file = join(fx.dir, "thesaurus.md");
	writeFileSync(file, THESAURUS);
	main(["build-index", fx.source, fx.index]);
	assert.match(main(["search", fx.index, fx.source, "перенос Лоранжери", "--thesaurus", file]), /^#50 .* ~ /m);
	assert.doesNotMatch(
		main([
			"search",
			fx.index,
			fx.source,
			"перенос Лоранжери",
			"--thesaurus",
			file,
			"--settings",
			'{"thesaurus":false,"partial":false}',
		]),
		/^#50/m,
	);
	assert.throws(
		() => main(["search", fx.index, fx.source, "x", "--thesaurus", join(fx.dir, "nope.md")]),
		/no thesaurus/,
	);
});
