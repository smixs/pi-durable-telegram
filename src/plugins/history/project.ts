import { createHash } from "node:crypto";

/** Bumped whenever extraction changes: an index built by another version is rebuilt. */
export const EXTRACT_VERSION = 5;
/** A document's text is capped: head and tail kept, the middle cut. */
export const TEXT_CAP = 20_000;
const TAIL = 4_000;
const MAX_EXACT = 64;

/** `quote`: text a human pasted into a message (a rich message's part after the human's own paragraphs). */
export type Part = "say" | "call" | "result" | "system" | "quote";
export type Origin = "human" | "reminder" | "guard" | "helper_assignment" | "forwarded" | "pasted" | "unknown";
export type Author = "user" | "pi" | "system";
export type SourceRow = { readonly id: number; readonly conversationId: number; readonly record: string };
export type Doc = {
	readonly entryId: number;
	readonly conversationId: number;
	readonly ts: number;
	readonly kind: string;
	readonly part: Part;
	/** Who wrote a `pi.user` entry; `null` for pi's own entries and system text. */
	readonly origin: Origin | null;
	readonly author: Author;
	readonly tool: string | null;
	readonly text: string;
	readonly exact: readonly string[];
};
export type ProjectContext = {
	/** The conversation is owned by a task (a helper's): its user entries are assignments. */
	readonly helper: boolean;
	/** True when this section text was already indexed: repeated prompt sections are indexed once. */
	readonly seenSection: (hash: string) => boolean;
};

type Block = { type?: string; text?: string; name?: string; arguments?: unknown };
type ModelMessage = {
	role?: string;
	content?: unknown;
	timestamp?: number;
	toolName?: string;
	sections?: Record<string, unknown>;
};
type EntryRecord = { kind?: string; model?: ModelMessage[] };

/**
 * One normaliser for the index and the query: NFC, lower case, ё→е. Keeps the length when it can, so an offset in the
 * normalised text is an offset in the original.
 */
export function normalize(text: string): string {
	const nfc = text.normalize("NFC");
	const lower = nfc.toLowerCase();
	const same = lower.length === nfc.length ? lower : Array.from(nfc, (ch) => lowerKeepingLength(ch)).join("");
	return same.replaceAll("ё", "е");
}

function lowerKeepingLength(ch: string): string {
	const lower = ch.toLowerCase();
	return lower.length === ch.length ? lower : ch;
}

/** Words as unicode61 splits them: runs of letters and digits. */
export function words(text: string): string[] {
	return normalize(text).match(/[\p{L}\p{N}]+/gu) ?? [];
}

const REMINDER = /^\[reminder[\s,\]]/iu;
const GUARD = /^\[(?:cto|сторож|деньги)|^\[[^\]\n]{1,80}\][^\n]{0,40}нужна реакция/iu;
/**
 * Machine inputs that reach pi without a bracket, as the corpus has them (09.11): the facts gate returning an unsent
 * answer, the board bus's own failures, its wake-ups (`<board>.ndjson <task> … Прочитай отчёт, запиши решение…`) and
 * its hand-over when the owner is away (`Владелец недоступен/занят: …/BOARD.ndjson … READY`).
 */
export const MACHINE_PREFIXES: readonly RegExp[] = [
	/^(?:\p{Extended_Pictographic}\uFE0F?\s*)?ФАКТЫ-ГЕЙТ:/u,
	/^BOARD-BUS:/u,
	/^\S*\/boards\/[\w.-]+\.ndjson\s[^\n]*Прочитай отчёт/u,
	/^Владелец недоступен\/занят:/u,
];
const FORWARDED = /^\[forwarded /iu;
/**
 * A rich message carries no author per block: the human's words and pasted text (pi's, an agent's) come mixed. In the
 * corpus (7 of 7) the human's own part starts the message and ends at the first empty paragraph, or, when the human
 * set a rule (`---`) after an empty paragraph with only plain typed paragraphs since the first empty one, at the rule
 * (#119652). The rest is pasted (its own `quote` document, never the human's), a `blockquote` block always is; a text
 * with no empty paragraph is all pasted (pi's renderer writes none).
 */
const RICH = /^\s*\[telegram rich_message\]\s*/iu;
const HUMAN_MARK = /^\[(?:voice transcript|attachment\]|telegram |\/)/iu;

/**
 * Who wrote a `pi.user` entry, by its markers: a helper conversation's input is an assignment; `[reminder …]` a
 * reminder; `[CTO-…]`, `[сторож …]`, `[<agent>] нужна реакция` and the machine prefixes a guard; a forward someone
 * else's text; a rich message unknown (no author per block); plain text and the Telegram channel's own markers (voice,
 * attachment, a command) the human; any other bracketed prefix is unknown.
 */
export function originOf(text: string, helper: boolean): Origin {
	if (helper) return "helper_assignment";
	const head = text.trimStart().slice(0, 300);
	if (REMINDER.test(head)) return "reminder";
	if (GUARD.test(head) || MACHINE_PREFIXES.some((p) => p.test(head))) return "guard";
	if (FORWARDED.test(head)) return "forwarded";
	if (RICH.test(head)) return richHuman(text) === undefined ? "unknown" : "human";
	if (!head.startsWith("[") || HUMAN_MARK.test(head)) return "human";
	return "unknown";
}

/**
 * The channel appends the message being answered: `(button under your message: «…»)`, `(reply to your message: «…»)`,
 * for a message not of pi's `(reply to message from <name>: «…»)`, for a selected part `(reply quoting: «…»)`; a rich
 * message gets it after its JSON. That text is already indexed as its own entry (or is someone else's); only the words
 * before it are the input's.
 */
const QUOTE_TAIL =
	/\s*\((?:(?:button under|reply to) (?:your )?message(?: from [^:()«\n]{1,60})?|reply quoting): «[\s\S]*»\)\s*$/u;

export function withoutQuote(text: string): string {
	return text.replace(QUOTE_TAIL, "");
}

const richJson = (text: string): unknown => JSON.parse(withoutQuote(text).replace(RICH, ""));
const blocksOf = (json: unknown): unknown[] => {
	const blocks = (json as { rich_message?: { blocks?: unknown } } | null)?.rich_message?.blocks;
	return Array.isArray(blocks) ? blocks : [];
};
const emptyParagraph = (block: unknown): boolean => {
	if ((block as { type?: unknown } | null)?.type !== "paragraph") return false;
	const line: string[] = [];
	richInline((block as { text?: unknown }).text, line, []);
	return line.join("").trim() === "";
};

/** A paragraph typed as is: its text one string, no bold, code or link (pasted text of pi's carries them). */
const plainParagraph = (block: unknown): block is { text: string } =>
	(block as { type?: unknown } | null)?.type === "paragraph" && typeof (block as { text?: unknown }).text === "string";
const RULE = /^(?:-{3,}|\*{3,}|_{3,})$/u;
const isQuote = (block: unknown): boolean => (block as { type?: unknown } | null)?.type === "blockquote";

/**
 * Where the human's part ends past the first empty paragraph: at a rule set off by an empty paragraph, when every block
 * from the first empty one to it is a plain paragraph; none otherwise (the first empty paragraph ends it).
 */
function ruleAfter(blocks: readonly unknown[], first: number): number | undefined {
	for (let i = first + 1; i < blocks.length; i++) {
		const block = blocks[i];
		if (!plainParagraph(block)) return undefined;
		if (RULE.test(block.text.trim())) return emptyParagraph(blocks[i - 1]) ? i : undefined;
	}
	return undefined;
}

/**
 * A rich message cut where the human's part ends (the first empty paragraph, or the human's rule past it): the human's
 * blocks before it, the pasted ones after it and any `blockquote`; none without an empty paragraph.
 */
function richSplit(text: string): { human: unknown[]; pasted: unknown[] } | undefined {
	if (!RICH.test(text)) return undefined;
	try {
		const blocks = blocksOf(richJson(text));
		const first = blocks.findIndex(emptyParagraph);
		if (first < 1) return undefined;
		const cut = ruleAfter(blocks, first) ?? first;
		const own = blocks.slice(0, cut);
		const human = own.filter((b) => !isQuote(b));
		return linesOf(human).length === 0
			? undefined
			: { human, pasted: [...own.filter(isQuote), ...blocks.slice(cut + 1)] };
	} catch {
		return undefined;
	}
}

const linesOf = (blocks: readonly unknown[]): string[] => {
	const out: string[] = [];
	richBlocks(blocks, out);
	return out;
};

/** The human's own words of a rich message: its paragraphs before the cut (`richSplit`); none without an empty one. */
export function richHuman(text: string): string | undefined {
	const split = richSplit(text);
	return split === undefined ? undefined : ["[telegram rich_message]", ...linesOf(split.human)].join("\n");
}

/** The text pasted into a rich message: the blocks after the cut and any blockquote; none without a cut or when empty. */
export function richPasted(text: string): string | undefined {
	const split = richSplit(text);
	const lines = split === undefined ? [] : linesOf(split.pasted);
	return lines.length === 0 ? undefined : lines.join("\n");
}

/** A rich message's JSON as its text: every `text` string in block order, one paragraph per line. */
export function richText(text: string): string {
	if (!RICH.test(text)) return text;
	try {
		const out: string[] = [];
		richBlocks(richJson(text), out);
		return ["[telegram rich_message]", ...out].join("\n");
	} catch {
		return text;
	}
}

/** What a user entry contributes: its words without the quoted message, a rich message as text (its human part). */
export function userText(text: string): string {
	return richHuman(text) ?? richText(withoutQuote(text));
}

/** Each block (paragraph, list item) one line; nested `blocks`, `items` and `rich_message` are blocks again. */
function richBlocks(node: unknown, out: string[]): void {
	for (const item of Array.isArray(node) ? node : [node]) {
		const line: string[] = [];
		richInline(item, line, out);
		if (line.join("").trim() !== "") out.push(line.join(""));
	}
}

/** A block's inline text: strings and `text` fields in order; a nested block list goes out on its own lines. */
function richInline(node: unknown, line: string[], out: string[]): void {
	if (typeof node === "string") {
		line.push(node);
		return;
	}
	if (Array.isArray(node)) {
		for (const n of node) richInline(n, line, out);
		return;
	}
	if (typeof node !== "object" || node === null) return;
	const o = node as Record<string, unknown>;
	if ("text" in o) richInline(o.text, line, out);
	for (const key of ["rich_message", "blocks", "items"]) if (key in o) richBlocks(o[key], out);
}

const SECRET = "[секрет]";
/** Secret shapes found in the corpus (CRITIC-1 F2): replaced before indexing and before `history_open` shows a row. */
const SECRETS: readonly [RegExp, string][] = [
	[/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, SECRET],
	[/\bsk-[A-Za-z0-9_-]{10,}/g, SECRET],
	[/\bAIza[0-9A-Za-z_-]{30,}/g, SECRET],
	[/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, SECRET],
	[/\bAKIA[0-9A-Z]{16}\b/g, SECRET],
	[/\b\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g, SECRET],
	[/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${SECRET}`],
];
/** `api_key = …`, `"token": "…"`, `PASSWORD=…`: the name, the separator, the value. */
const ASSIGNED = /\b([\w-]*(?:key|token|password|passwd|secret))(["']?\s*[=:]\s*["']?)([A-Za-z0-9_+/=.~-]+)/gi;

/**
 * A value worth masking: letters and digits together, or a long mixed-case run; a word, a placeholder, a number or code
 * (`key: string`, `token=...`, `chatKey: 123`) is not one. Names of passwords and secrets take shorter values.
 */
function secretLike(name: string, value: string): boolean {
	const min = /password|passwd|secret/i.test(name) ? 6 : 8;
	if (value.length < min || /^\d+$/.test(value)) return false;
	if (/\d/.test(value) && /[A-Za-z]/.test(value)) return true;
	return value.length >= 24 && /[A-Z]/.test(value) && /[a-z]/.test(value) && !value.includes(".");
}

export function redact(text: string): string {
	let out = text;
	for (const [pattern, replacement] of SECRETS) out = out.replace(pattern, replacement);
	return out.replace(ASSIGNED, (whole, name: string, sep: string, value: string) =>
		/^no/i.test(name) || !secretLike(name, value) ? whole : `${name}${sep}${SECRET}`,
	);
}

const PATH = /(?:~|\.{1,2})?\/?[\w.~+@%-]+(?:\/[\w.~+@%-]+)+/g;
const COMPOUND = /[a-z0-9]+(?:[-_.:][a-z0-9]+)+/g;
const HEX = /\b[0-9a-f]{7,40}\b/g;
const LETTER_DIGIT = /\b[a-z]+\d+[a-z0-9]*\b/g;

/** Identifiers matched as exact strings, not through the tokenizer: paths, task ids, SHAs, UUIDs, `r123`-style ids. */
const KEEP: readonly [RegExp, (token: string) => boolean][] = [
	[PATH, () => true],
	[COMPOUND, (t) => /\d/.test(t) || (t.match(/[-_.:]/g)?.length ?? 0) >= 2],
	[HEX, (t) => /\d/.test(t) && /[a-f]/.test(t)],
	[LETTER_DIGIT, () => true],
];

/** Identifiers matched as exact strings, not through the tokenizer: paths, task ids, SHAs, UUIDs, `r123`-style ids. */
export function exactTokens(text: string): string[] {
	const lower = text.toLowerCase();
	const found = new Set<string>();
	for (const [pattern, keep] of KEEP)
		for (const m of lower.matchAll(pattern)) {
			const token = m[0].replace(/[.:_-]+$/, "");
			if (keep(m[0]) && token.length >= 3 && token.length <= 160 && found.size < MAX_EXACT) found.add(token);
		}
	return [...found];
}

export function cap(text: string): string {
	if (text.length <= TEXT_CAP) return text;
	return `${text.slice(0, TEXT_CAP - TAIL)}\n…\n${text.slice(-TAIL)}`;
}

export const sha1 = (text: string): string => createHash("sha1").update(text).digest("hex");

const blocks = (content: unknown): Block[] => (Array.isArray(content) ? (content as Block[]) : []);
const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: blocks(content)
				.filter((b) => b.type === "text" && typeof b.text === "string")
				.map((b) => b.text)
				.join("\n");

/** A call as text: the tool's name, then each argument, strings raw (a command reads as written). */
export function callText(block: Block): string {
	const args = block.arguments;
	const fields =
		typeof args === "object" && args !== null
			? Object.entries(args as Record<string, unknown>).map(
					([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
				)
			: [JSON.stringify(args ?? null)];
	return [`${block.name ?? "?"}`, ...fields].join("\n");
}

function doc(
	row: SourceRow,
	kind: string,
	ts: number,
	fields: Omit<Doc, "entryId" | "conversationId" | "ts" | "kind">,
) {
	return { entryId: row.id, conversationId: row.conversationId, ts, kind, ...fields };
}

function assistantDocs(row: SourceRow, message: ModelMessage, ts: number): Doc[] {
	const content = blocks(message.content);
	const say = content
		.filter((b) => b.type === "text" && typeof b.text === "string" && b.text.trim() !== "")
		.map((b) => b.text)
		.join("\n");
	const calls = content.filter((b) => b.type === "toolCall");
	const out: Doc[] = [];
	const base = { origin: null, author: "pi" as const };
	if (say !== "") out.push(doc(row, "pi.assistant", ts, { ...base, part: "say", tool: null, ...body(say) }));
	if (calls.length > 0) {
		const text = calls.map(callText).join("\n\n");
		const tool = [...new Set(calls.map((b) => b.name ?? "?"))].join(",");
		out.push(doc(row, "pi.assistant", ts, { ...base, part: "call", tool, ...body(text) }));
	}
	return out;
}

/** Recall echoes memory files into every turn: indexing it would repeat the vault, not record what happened. */
const UNINDEXED_SECTIONS = new Set(["memory_recall"]);

const body = (raw: string) => {
	const text = cap(redact(raw));
	return { text, exact: exactTokens(text) };
};

function freshSections(message: ModelMessage, context: ProjectContext): string[] {
	const content = textOf(message.content);
	const named = Object.entries(message.sections ?? {})
		.filter(([key]) => !UNINDEXED_SECTIONS.has(key))
		.map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)] as const);
	return [["content", content] as const, ...named]
		.filter(([key, text]) => text.trim() !== "" && !context.seenSection(sha1(`${key}\n${text}`)))
		.map(([key, text]) => (key === "content" ? text : `[${key}]\n${text}`));
}

function systemDoc(row: SourceRow, message: ModelMessage, ts: number, context: ProjectContext): Doc[] {
	const pieces = freshSections(message, context);
	if (pieces.length === 0) return [];
	const fields = { part: "system" as const, origin: null, author: "system" as const, tool: null };
	return [doc(row, "pi.system", ts, { ...fields, ...body(pieces.join("\n\n")) })];
}

/**
 * The searchable documents of one durable entry: a user input (`say`, with its origin) and the text pasted into it
 * (`quote`, origin `pasted`), pi's text (`say`) and its calls (`call`) as separate documents, a tool result (`result`),
 * new prompt sections and compaction summaries (`system`). Thinking is never indexed; a reset has no text.
 */
export function project(row: SourceRow, context: ProjectContext): Doc[] {
	const record = JSON.parse(row.record) as EntryRecord;
	const kind = record.kind ?? "";
	const message = record.model?.[0];
	if (message === undefined) return [];
	const ts = typeof message.timestamp === "number" ? message.timestamp : 0;
	if (kind === "pi.assistant") return assistantDocs(row, message, ts);
	if (kind === "pi.system") return systemDoc(row, message, ts, context);
	const original = textOf(message.content);
	const fields = plainFields(kind, original, message, context);
	const text = kind === "pi.user" ? userText(original) : original;
	const out = fields === undefined || text.trim() === "" ? [] : [doc(row, kind, ts, { ...fields, ...body(text) })];
	const pasted = kind === "pi.user" ? richPasted(original) : undefined;
	if (pasted !== undefined) out.push(doc(row, kind, ts, { ...PASTED, ...body(pasted) }));
	return out;
}

const PASTED = { part: "quote", origin: "pasted", author: "user", tool: null } as const;

function plainFields(kind: string, text: string, message: ModelMessage, context: ProjectContext) {
	if (kind === "pi.user")
		return { part: "say" as const, origin: originOf(text, context.helper), author: "user" as const, tool: null };
	if (kind === "pi.tool-result")
		return { part: "result" as const, origin: null, author: "pi" as const, tool: message.toolName ?? null };
	if (kind === "pi.compaction") return { part: "system" as const, origin: null, author: "system" as const, tool: null };
	return undefined;
}

/** Everything an entry says, thinking left out, uncapped, secrets masked: what `history_open` shows. */
export function fullText(record: string): { kind: string; ts: number; text: string; tool: string | null } {
	const full = rawText(record);
	return { ...full, text: redact(full.text) };
}

function rawText(record: string): { kind: string; ts: number; text: string; tool: string | null } {
	const parsed = JSON.parse(record) as EntryRecord;
	const kind = parsed.kind ?? "";
	const message = parsed.model?.[0];
	const ts = typeof message?.timestamp === "number" ? message.timestamp : 0;
	if (message === undefined) return { kind, ts, text: "", tool: null };
	if (kind === "pi.assistant") {
		const parts = blocks(message.content).flatMap((b) =>
			b.type === "text" && b.text ? [b.text] : b.type === "toolCall" ? [`→ ${callText(b)}`] : [],
		);
		return { kind, ts, text: parts.join("\n\n"), tool: null };
	}
	if (kind === "pi.system") {
		const sections = Object.entries(message.sections ?? {}).map(
			([key, value]) => `[${key}]\n${typeof value === "string" ? value : JSON.stringify(value)}`,
		);
		return { kind, ts, text: [textOf(message.content), ...sections].filter(Boolean).join("\n\n"), tool: null };
	}
	return { kind, ts, text: textOf(message.content), tool: message.toolName ?? null };
}
