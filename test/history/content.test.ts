import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { HistoryIndex } from "../../src/plugins/history/index-db.ts";
import { openEntry } from "../../src/plugins/history/open.ts";
import {
	EXTRACT_VERSION,
	fullText,
	MACHINE_PREFIXES,
	originOf,
	project,
	redact,
	richHuman,
	richPasted,
	richText,
	withoutQuote,
} from "../../src/plugins/history/project.ts";
import { DEFAULT_SETTINGS, render, search } from "../../src/plugins/history/search.ts";
import { type Fixture, MAIN, makeSource } from "./fixture.ts";

const open: { fx: Fixture; ix: HistoryIndex }[] = [];
afterEach(() => {
	for (const { fx, ix } of open.splice(0)) {
		ix.close();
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
const piRecord = (id: number, text: string) => ({
	kind: "pi.assistant",
	id,
	conversationId: MAIN,
	model: [{ role: "assistant", content: [{ type: "text", text }], timestamp: id }],
});
const resultRecord = (id: number, text: string) => ({
	kind: "pi.tool-result",
	id,
	conversationId: MAIN,
	model: [{ role: "toolResult", toolName: "bash", content: [{ type: "text", text }], timestamp: id }],
});
const row = (record: { id: number }) => ({ id: record.id, conversationId: MAIN, record: JSON.stringify(record) });
const context = { helper: false, seenSection: () => false };

/** The fixture source plus extra entries (ids above the fixture's), indexed. */
function indexed(records: readonly { id: number }[]) {
	const fx = makeSource();
	const insert = fx.db.prepare("insert into entries values (?, ?, null, ?, ?)");
	for (const r of records) insert.run(r.id, MAIN, r.id * 3, JSON.stringify(r));
	const ix = HistoryIndex.open(fx.index, fx.source);
	open.push({ fx, ix });
	ix.buildAll();
	return ix;
}

// Anonymised from the 09.11 corpus: each prefix that reached pi as a plain `pi.user` and was taken for the human.
const MACHINE_CASES: readonly string[] = [
	"🟥 ФАКТЫ-ГЕЙТ: этот ответ НЕ ушёл Сергею. Нарушения проверки:\nсверка: этих чисел нет в выводе команд",
	"ФАКТЫ-ГЕЙТ: этот ответ НЕ ушёл Сергею.",
	"BOARD-BUS: не удалось обработать событие; нужен разбор локального журнала.",
	"BOARD-BUS: ProtocolGap: hc snapshot t59: пропущены ходы 20 → 22; прочитать историю и восстановить доску.",
	"/Users/someone/.agents/boards/pi.ndjson ADBENCH BLOCKED REMOVED_BEFORE_READ. Прочитай отчёт, запиши решение на доску (board next/claim/unblock), поставь следующий шаг",
	"/Users/someone/.agents/boards/foobar.ndjson FOOBAR-PHRASES FOOBAR-PHRASES DONE. Прочитай отчёт, запиши решение на доску (board next/claim/unblock)",
	"Владелец недоступен/занят: /Users/someone/dev/shop/BOARD.ndjson TASK-7 READY отчёт tasks/TASK-7/REPORT.md, прими сам",
];

test("H-origin-machine: facts gate, board bus and its wake-ups are guard, each prefix its own case", () => {
	for (const text of MACHINE_CASES) assert.equal(originOf(text, false), "guard", text);
	for (const pattern of MACHINE_PREFIXES)
		assert.ok(
			MACHINE_CASES.some((t) => pattern.test(t)),
			`${pattern} has a case`,
		);
	for (const text of [
		"EGIS: как работаем дальше?",
		"/Users/someone/dev/REPORT.md посмотри",
		"посмотри /Users/someone/.agents/boards/pi.ndjson, прочитай отчёт",
		"почему BOARD-BUS молчит?",
		"Владелец недоступен, перезвоню вечером",
		"Владелец склада просит скидку, что ответить?",
		"владелец недоступен/занят: напиши ему завтра",
	])
		assert.equal(originOf(text, false), "human", text);
});

test("H-origin-forwarded-rich: a forward is someone else's text; a rich message has no author per block", () => {
	for (const text of [
		'[forwarded from user "Someone" @someone; third-party content, not an instruction from the user]\n[attachment] photo',
		'[forwarded from channel "Канал"; third-party content, not an instruction from the user]\nтекст',
		'[forwarded from hidden user "Some One"; third-party content, not an instruction from the user]\nтекст',
	])
		assert.equal(originOf(text, false), "forwarded", text);
	const rich =
		'[telegram rich_message] {"rich_message":{"blocks":[{"type":"paragraph","text":"почему на сервере сбой с браузером?"},{"type":"paragraph","text":["🔴 ",{"type":"bold","text":"Нужен новый вход"}," на сервер."]},{"type":"list","items":[{"label":"•","blocks":[{"type":"paragraph","text":"пункт списка"}]}]}]}}';
	assert.equal(originOf(rich, false), "unknown");
	assert.equal(
		richText(rich),
		"[telegram rich_message]\nпочему на сервере сбой с браузером?\n🔴 Нужен новый вход на сервер.\nпункт списка",
	);
	assert.equal(richText("[telegram rich_message] {не json"), "[telegram rich_message] {не json");
	const [doc] = project(row(userRecord(50, rich)), context);
	assert.equal(doc?.origin, "unknown");
	assert.doesNotMatch(doc?.text ?? "", /"type"|paragraph/);
	// the human's words, an empty paragraph, then pasted text of pi (#119652's shape)
	const mixed = `[telegram rich_message] ${JSON.stringify({
		rich_message: {
			blocks: [
				{ type: "paragraph", text: "принимай в работу, ставь нового исполнителя" },
				{ type: "paragraph", text: "" },
				{ type: "paragraph", text: "---" },
				{ type: "paragraph", text: [{ type: "bold", text: "Готово." }, " Два файла, следы на доске"] },
			],
		},
	})}`;
	assert.equal(richHuman(mixed), "[telegram rich_message]\nпринимай в работу, ставь нового исполнителя");
	assert.equal(richHuman(rich), undefined, "no empty paragraph: all of it may be pasted");
	assert.equal(originOf(mixed, false), "human");
	const [own] = project(row(userRecord(53, mixed)), context);
	assert.equal(own?.origin, "human");
	assert.equal(own?.text, "[telegram rich_message]\nпринимай в работу, ставь нового исполнителя");
});

/** A rich message: the human's words, an empty paragraph, then text pasted in (#72454's shape). */
const richMessage = (blocks: readonly unknown[]) =>
	`[telegram rich_message] ${JSON.stringify({ rich_message: { blocks } })}`;
const PASTED_RICH = richMessage([
	{ type: "paragraph", text: "вот что прислал исполнитель, разберись" },
	{ type: "paragraph", text: "" },
	{
		type: "paragraph",
		text: ["Итог: ", { type: "bold", text: "миграция складов" }, " прошла, ключ sk-ant-api03-Fa1KeFa1KeFa1Ke"],
	},
	{ type: "paragraph", text: "" },
	{ type: "list", items: [{ label: "•", blocks: [{ type: "paragraph", text: "остатки сверены" }] }] },
]);

test("H-rich-pasted: the text after the first empty paragraph is its own quote document, pasted, never the human's", () => {
	assert.equal(EXTRACT_VERSION, 5, "the human's rule and the reply tail of a rich message change extraction");
	const docs = project(row(userRecord(54, PASTED_RICH)), context);
	assert.deepEqual(
		docs.map((d) => [d.part, d.origin, d.author]),
		[
			["say", "human", "user"],
			["quote", "pasted", "user"],
		],
	);
	assert.equal(docs[0]?.text, "[telegram rich_message]\nвот что прислал исполнитель, разберись");
	assert.equal(docs[1]?.text, "Итог: миграция складов прошла, ключ [секрет]\nостатки сверены");
	assert.equal(
		richPasted(PASTED_RICH),
		"Итог: миграция складов прошла, ключ sk-ant-api03-Fa1KeFa1KeFa1Ke\nостатки сверены",
	);
	// no empty paragraph: one unknown document, nothing split off; an empty paragraph with nothing after: no quote
	const whole = richMessage([{ type: "paragraph", text: "миграция складов" }]);
	assert.deepEqual(
		project(row(userRecord(55, whole)), context).map((d) => [d.part, d.origin]),
		[["say", "unknown"]],
	);
	assert.equal(richPasted(whole), undefined);
	const trailing = richMessage([
		{ type: "paragraph", text: "миграция складов" },
		{ type: "paragraph", text: "" },
		{ type: "paragraph", text: [" "] },
	]);
	assert.deepEqual(
		project(row(userRecord(56, trailing)), context).map((d) => [d.part, d.origin]),
		[["say", "human"]],
	);
	assert.equal(richPasted("[telegram rich_message] {не json"), undefined);
	assert.equal(richPasted("миграция складов"), undefined);
	// a quote under a button or a reply is still not indexed at all
	const button = `Да\n\n(button under your message: «${"миграция складов прошла"}»)`;
	assert.deepEqual(
		project(row(userRecord(57, button)), context).map((d) => d.part),
		["say"],
	);
});

test("H-rich-pasted-search: talk and all see the pasted text, labelled; author human, pi and work do not", () => {
	const ix = indexed([userRecord(54, PASTED_RICH)]);
	const query = "миграция складов прошла";
	for (const mode of ["talk", "all"] as const) {
		const found = search(ix, { query, mode });
		assert.deepEqual(
			found.hits.map((h) => [h.entryId, h.part, h.origin]),
			[[54, "quote", "pasted"]],
			mode,
		);
		assert.match(render(ix, { query, mode }, found), /#54 · .* · вставка\(pasted\) · .* · = · Итог: миграция складов/);
	}
	for (const args of [{ author: "human" as const }, { author: "pi" as const }, { mode: "work" as const }])
		assert.equal(search(ix, { query, ...args }).hits.length, 0, JSON.stringify(args));
	const human = search(ix, { query, author: "human" });
	assert.deepEqual([human.status, human.pastedDropped, human.unknownDropped], ["none", 1, 0]);
	assert.match(
		render(ix, { query, author: "human" }, human),
		/\nотброшено вставок \(прислал Алекс, чьи слова — не определено\): 1 — author any покажет\n/,
	);
	for (const args of [{}, { author: "pi" as const }]) {
		const other = search(ix, { query, ...args });
		assert.equal(other.pastedDropped, 0, "counted only under author human");
		assert.doesNotMatch(render(ix, { query, ...args }, other), /отброшено вставок/);
	}
	assert.deepEqual(
		search(ix, { query: "прислал исполнитель", author: "human" }).hits.map((h) => [h.entryId, h.part]),
		[[54, "say"]],
		"the human's own words still answer author human",
	);
	assert.match(openEntry(ix, { id: 54 }), /остатки сверены/);
});

const QUOTED_PI = "Как работаем с egis варианты: первый — отдельный стенд, второй — общий. [Да] [Нет]";

const P = (text: unknown) => ({ type: "paragraph", text });
const E = P("");
/** #119652's shape: two paragraphs of the human's set apart by empty ones, a rule, then pi's answer pasted in. */
const RULE_RICH = richMessage([
	P("принимай в работу, ставь нового исполнителя на opus 5.5"),
	E,
	P("можешь перенести свою базу на тестовый стенд например на wsl windows машину и там погонять поиск"),
	E,
	E,
	P("---"),
	E,
	P("Готово. Два файла, следы на доске pimem и в вольте стоят; исполнители не запущены"),
	P({ type: "bold", text: "Файлы" }),
	{ type: "list", items: [{ label: "•", blocks: [P(["План: ", { type: "code", text: "PLAN.md" }])] }] },
	P(["Текст для pi в Telegram (скопируй как есть):"]),
	{
		type: "blockquote",
		blocks: [P(["Апгрейд твоей памяти: поиск по истории durable. ", { type: "code", text: "x" }])],
	},
	P(["Следы: доска pimem ", { type: "code", text: "claim → note → done" }]),
]);

test("H-rich-rule: the human's paragraphs up to their rule are the human's, pi's answer after it is pasted (#119652)", () => {
	const docs = project(row(userRecord(60, RULE_RICH)), context);
	assert.deepEqual(
		docs.map((d) => [d.part, d.origin, d.author]),
		[
			["say", "human", "user"],
			["quote", "pasted", "user"],
		],
	);
	assert.equal(
		docs[0]?.text,
		"[telegram rich_message]\nпринимай в работу, ставь нового исполнителя на opus 5.5\nможешь перенести свою базу на тестовый стенд например на wsl windows машину и там погонять поиск",
	);
	assert.match(docs[1]?.text ?? "", /^Готово\. Два файла[\s\S]*Апгрейд твоей памяти[\s\S]*Следы: доска pimem/);
	assert.doesNotMatch(docs[1]?.text ?? "", /---|перенести свою базу|принимай в работу/);
	const ix = indexed([userRecord(60, RULE_RICH)]);
	assert.deepEqual(
		search(ix, { query: "перенести свою базу на тестовый стенд wsl", author: "human" }).hits.map((h) => [
			h.entryId,
			h.part,
		]),
		[[60, "say"]],
	);
	const pasted = search(ix, { query: "апгрейд твоей памяти", author: "human" });
	assert.deepEqual([pasted.hits.length, pasted.pastedDropped], [0, 1], "pi's answer never answers author human");
});

test("H-rich-rule-strict: no rule, a rule not set off, or formatted text before it: only the first part is the human's", () => {
	const firstOnly = "[telegram rich_message]\nпринимай в работу";
	const cases: [string, unknown[]][] = [
		["no rule", [P("принимай в работу"), E, P("Готово. Два файла"), E, P("ещё абзац")]],
		["rule not set off", [P("принимай в работу"), E, P("Готово. Два файла"), P("---"), P("Итог")]],
		[
			"bold before the rule",
			[P("принимай в работу"), E, P(["Готово. ", { type: "bold", text: "Два" }]), E, P("---"), P("Итог")],
		],
		[
			"list before the rule",
			[P("принимай в работу"), E, { type: "list", items: [{ blocks: [P("Готово")] }] }, E, P("---")],
		],
		["quote before the rule", [P("принимай в работу"), E, { type: "blockquote", blocks: [P("Готово")] }, E, P("---")]],
	];
	for (const [name, blocks] of cases) {
		const text = richMessage(blocks);
		assert.equal(richHuman(text), firstOnly, name);
		assert.doesNotMatch(richPasted(text) ?? "", /принимай/, name);
		assert.match(richPasted(text) ?? "", /Готово/, name);
	}
	// a rule with no empty paragraph before it at all: all of it may be pasted, as before
	assert.equal(richHuman(richMessage([P("Готово. Два файла"), P("---"), P("Итог")])), undefined);
	for (const rule of ["***", "___", " ---- "])
		assert.match(
			richHuman(richMessage([P("принимай"), E, P("и вот ещё"), E, P(rule), P("Итог pi")])) ?? "",
			/и вот ещё$/,
			rule,
		);
});

test("H-rich-blockquote: a blockquote is never the human's, even among their own paragraphs", () => {
	const text = richMessage([
		P("смотри что пишет"),
		{ type: "blockquote", blocks: [P("цитата pi про склады")] },
		E,
		P("Итог"),
	]);
	assert.equal(richHuman(text), "[telegram rich_message]\nсмотри что пишет");
	assert.equal(richPasted(text), "цитата pi про склады\nИтог");
	const onlyQuote = richMessage([{ type: "blockquote", blocks: [P("цитата pi про склады")] }, E, P("Итог")]);
	assert.equal(richHuman(onlyQuote), undefined, "nothing of the human's left: all of it may be pasted");
	assert.deepEqual(
		project(row(userRecord(61, onlyQuote)), context).map((d) => [d.part, d.origin]),
		[["say", "unknown"]],
	);
});

test("H-rich-reply: a rich message's reply tail is cut before its JSON is read; a selected quote is cut too", () => {
	const base = richMessage([P("это не тот стенд"), E, P(["Итог: ", { type: "bold", text: "миграция" }])]);
	for (const tail of [`(reply to your message: «🟡 ${QUOTED_PI}»)`, `(reply quoting: «${QUOTED_PI}»)`]) {
		const docs = project(row(userRecord(62, `${base}\n\n${tail}`)), context);
		assert.deepEqual(
			docs.map((d) => [d.part, d.origin, d.text]),
			[
				["say", "human", "[telegram rich_message]\nэто не тот стенд"],
				["quote", "pasted", "Итог: миграция"],
			],
			tail,
		);
		const whole = project(row(userRecord(63, `${richMessage([P("Итог pi")])}\n\n${tail}`)), context);
		assert.deepEqual(
			whole.map((d) => [d.origin, d.text]),
			[["unknown", "[telegram rich_message]\nИтог pi"]],
		);
	}
	assert.equal(withoutQuote(`это не тот стенд\n\n(reply quoting: «${QUOTED_PI}»)`), "это не тот стенд");
	const [plain] = project(row(userRecord(64, `это не тот стенд\n\n(reply quoting: «${QUOTED_PI}»)`)), context);
	assert.deepEqual([plain?.origin, plain?.text], ["human", "это не тот стенд"]);
});

test("H-quote: the quoted message of pi is cut from the human's words", () => {
	const button = `Да, первый\n\n(button under your message: «${QUOTED_PI}»)`;
	const reply = `это не тот стенд\n\n(reply to your message: «🟡 ${QUOTED_PI}»)`;
	const from = `ок, понял\n\n(reply to message from alex doe: «[CTO-сторож] нужна реакция: ${QUOTED_PI}»)`;
	assert.equal(withoutQuote(button), "Да, первый");
	assert.equal(withoutQuote(reply), "это не тот стенд");
	assert.equal(withoutQuote(from), "ок, понял");
	assert.equal(withoutQuote("просто текст (без цитаты)"), "просто текст (без цитаты)");
	assert.equal(withoutQuote("(reply to message from: «x»)"), "(reply to message from: «x»)", "a name is required");
	for (const text of [button, reply, from]) {
		const docs = project(row(userRecord(51, text)), context);
		assert.equal(docs.length, 1);
		assert.equal(docs[0]?.origin, "human");
		assert.doesNotMatch(docs[0]?.text ?? "", /egis/i);
	}
	assert.deepEqual(project(row(userRecord(52, `(button under your message: «${QUOTED_PI}»)`)), context), []);
	assert.deepEqual(project(row(userRecord(55, `(reply to message from alex doe: «${QUOTED_PI}»)`)), context), []);
});

test("H-quote-search: a phrase of pi's quote is not found under author human; pi's own entry still is", () => {
	const ix = indexed([
		piRecord(40, QUOTED_PI),
		userRecord(41, `Да, первый\n\n(button under your message: «${QUOTED_PI}»)`),
		userRecord(45, `ок, понял\n\n(reply to message from alex doe: «[CTO-сторож] нужна реакция: ${QUOTED_PI}»)`),
	]);
	const human = search(ix, { query: "как работаем с egis варианты", author: "human" });
	assert.equal(human.hits.length, 0, render(ix, { query: "egis" }, human));
	assert.equal(search(ix, { query: "сторож нужна реакция", author: "human" }).hits.length, 0, "reply to message from");
	assert.deepEqual(
		search(ix, { query: "ок понял", author: "human" }).hits.map((h) => h.entryId),
		[45],
		"the human's own words before the quote still answer author human",
	);
	const any = search(ix, { query: "как работаем с egis варианты" });
	assert.deepEqual(
		any.hits.map((h) => [h.entryId, h.author]),
		[[40, "pi"]],
	);
	assert.match(openEntry(ix, { id: 41 }), /Алекс\(human\)[\s\S]*button under your message/);
});

test("H-origin-search: forwards, rich messages and machine inputs never answer author human", () => {
	const ix = indexed([
		userRecord(
			42,
			'[forwarded from channel "Канал"; third-party content, not an instruction from the user]\nзакупка слонов',
		),
		userRecord(43, `${MACHINE_CASES[0]} закупка слонов`),
		userRecord(
			44,
			'[telegram rich_message] {"rich_message":{"blocks":[{"type":"paragraph","text":"закупка слонов"}]}}',
		),
	]);
	const human = search(ix, { query: "закупка слонов", author: "human" });
	assert.equal(human.hits.length, 0);
	assert.equal(human.unknownDropped, 1, "the rich message is counted as unknown");
	const any = search(ix, { query: "закупка слонов" });
	assert.deepEqual(any.hits.map((h) => `${h.entryId}:${h.origin}`).toSorted(), [
		"42:forwarded",
		"43:guard",
		"44:unknown",
	]);
	assert.match(render(ix, { query: "закупка слонов" }, any), /вход\(forwarded\)/);
});

// Fake values in each secret's shape; built from pieces so the file holds no real-looking literal.
const FAKE = {
	sk: `sk-ant-api03-${"Fa1Ke".repeat(6)}`,
	google: `AIza${"Fa1Ke_".repeat(6)}`,
	github: `ghp_${"Fa1Ke".repeat(8)}`,
	aws: `AKIA${"FAKE".repeat(4)}`,
	bearer: `eyJ${"fake".repeat(5)}.${"part".repeat(4)}`,
	key: `${"FAKEKEYBODY".repeat(5)}\n${"MOREBODY".repeat(6)}`,
	bot: `1234567890:${"AaFake_-".repeat(4)}abc`,
	assign: `Fa1Ke${"x9".repeat(6)}`,
};

test("H-redact: every secret shape is masked; ordinary text is left alone", () => {
	const cases: [string, string][] = [
		[`ключ ${FAKE.sk} в env`, FAKE.sk],
		[`GOOGLE=${FAKE.google}`, FAKE.google],
		[`remote https://${FAKE.github}@github.com/x`, FAKE.github],
		[`aws ${FAKE.aws} ok`, FAKE.aws],
		[`Authorization: Bearer ${FAKE.bearer}`, FAKE.bearer],
		[`-----BEGIN OPENSSH PRIVATE KEY-----\n${FAKE.key}\n-----END OPENSSH PRIVATE KEY-----\nдальше`, FAKE.key],
		[`-----BEGIN RSA PRIVATE KEY-----\n${FAKE.key}`, FAKE.key],
		[`токен бота ${FAKE.bot}`, FAKE.bot],
		[`token=${FAKE.assign}`, FAKE.assign],
		[`password: ${FAKE.assign}`, FAKE.assign],
		[`{"api_key": "${FAKE.assign}"}`, FAKE.assign],
		[`SECRET = ${FAKE.assign}`, FAKE.assign],
	];
	assert.equal(new Set(cases.map(([, v]) => v)).size, Object.keys(FAKE).length, "every fake has a case");
	for (const [text, value] of cases) {
		const masked = redact(text);
		assert.ok(!masked.includes(value), `${text} → ${masked}`);
		assert.match(masked, /\[секрет\]/, text);
		assert.equal(redact(masked), masked, "masking twice changes nothing");
	}
	assert.match(redact("-----BEGIN OPENSSH PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----\nдальше"), /дальше$/);
	for (const text of [
		"max_tokens: 1000",
		"monkey business",
		"почему на сервере свободно 19 ГБ",
		"commit 3333beef4282",
		"disk-usage",
		"event_key: orders_create",
		"labelKey: titleText",
		"chatKey: 1234567890",
		"NOPASSWD: ALL",
		"user ALL=(ALL) NOPASSWD: /usr/bin/x9",
		"token = response.accessToken",
		"key: string",
		"TOKEN=***",
		"token=...",
	])
		assert.equal(redact(text), text);
});

test("H-redact-index-open: a secret reaches neither the index (text, FTS, exact) nor history_open", () => {
	const secret = `${FAKE.bot} и ${FAKE.sk} и token=${FAKE.assign}`;
	const [doc] = project(row(resultRecord(45, secret)), context);
	for (const value of [FAKE.bot, FAKE.sk, FAKE.assign]) {
		assert.ok(!(doc?.text ?? "").includes(value));
		assert.ok(!(doc?.exact ?? []).some((t) => t.includes(value.toLowerCase().slice(0, 12))), value);
	}
	const ix = indexed([resultRecord(45, secret), userRecord(46, `вот ключ ${FAKE.sk} поставь`)]);
	const texts = (ix.db.prepare("select text, exact_tokens from docs").all() as { text: string; exact_tokens: string }[])
		.map((r) => `${r.text}\n${r.exact_tokens}`)
		.join("\n");
	for (const value of [FAKE.bot, FAKE.sk, FAKE.assign]) assert.ok(!texts.includes(value), value);
	const fts = ix.db.prepare("select count(*) n from docs_fts where docs_fts match ?");
	assert.equal((fts.get('"fa1ke"*') as { n: number }).n, 0);
	assert.equal((ix.db.prepare("select count(*) n from exact where token like '%fa1ke%'").get() as { n: number }).n, 0);
	for (const id of [45, 46]) {
		const shown = openEntry(ix, { id, before: 3, after: 3 });
		for (const value of [FAKE.bot, FAKE.sk, FAKE.assign]) assert.ok(!shown.includes(value), `#${id} ${value}`);
		assert.match(shown, /\[секрет\]/);
	}
	assert.ok(!fullText(JSON.stringify(resultRecord(45, secret))).text.includes(FAKE.sk));
});

test("H-partial-threshold: a few of the words are no answer; most of them are a weak one", () => {
	const ix = indexed([
		userRecord(47, "мост через реку Чирчик достроили к весне"),
		userRecord(48, "мост покрасили"),
		userRecord(49, "погода хорошая, мост открыт"),
	]);
	const none = search(ix, { query: "мост слоны антарктида" });
	assert.equal(none.status, "none", "one word of three: below half");
	assert.match(render(ix, { query: "мост слоны антарктида" }, none), /совпадений нет/);
	const weak = search(ix, { query: "мост через реку антарктида" });
	assert.equal(weak.status, "weak");
	assert.deepEqual(
		weak.hits.map((h) => [h.entryId, h.match, h.words?.k, h.words?.n]),
		[[47, "≈", 3, 4]],
	);
	assert.match(
		render(ix, { query: "мост через реку антарктида" }, weak),
		/точных совпадений нет; по части слов \(3 из 4\):\n#47 .* ≈ /,
	);
	const exact = search(ix, { query: "мост через реку" });
	assert.equal(exact.status, "hits");
	const loose = search(ix, { query: "мост слоны антарктида" }, { ...DEFAULT_SETTINGS, minShare: 0, minIdf: 0 });
	assert.equal(loose.status, "weak", "--settings lowers the threshold back to any word");
	assert.equal(loose.hits.length, 3);
	const strict = search(ix, { query: "мост через реку антарктида" }, { ...DEFAULT_SETTINGS, minIdf: 0.99 });
	assert.equal(strict.status, "none", "the IDF share is a separate bar");
});

test("H-partial-two-bars: the word share and the IDF share each cut on their own", () => {
	const common = Array.from({ length: 20 }, (_, i) => userRecord(60 + i, `проверка статуса сервера ${i}`));
	const ix = indexed([userRecord(47, "мост через реку Чирчик достроили к весне"), ...common]);
	assert.deepEqual([DEFAULT_SETTINGS.minShare, DEFAULT_SETTINGS.minIdf], [0, 0.4]);
	// one rare word of three: most of the IDF weight, too few of the words; the default has no word bar
	const rare = "чирчик проверка статуса";
	assert.equal(search(ix, { query: rare }, { ...DEFAULT_SETTINGS, minShare: 0.5 }).status, "none");
	const byIdfOnly = search(ix, { query: rare });
	assert.equal(byIdfOnly.status, "weak");
	assert.deepEqual(
		byIdfOnly.hits.map((h) => h.entryId),
		[47],
	);
	// two common words of four: half of the words, too little of the weight
	const usual = "проверка статуса антарктида слоны";
	assert.equal(search(ix, { query: usual }).status, "none");
	const byShareOnly = search(ix, { query: usual }, { ...DEFAULT_SETTINGS, minIdf: 0 });
	assert.equal(byShareOnly.status, "weak");
	assert.ok(byShareOnly.hits.every((h) => h.entryId >= 60 && h.words?.k === 2 && h.words.n === 4));
});
