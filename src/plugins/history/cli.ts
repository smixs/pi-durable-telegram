import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CALL_BATCH, HistoryIndex } from "./index-db.ts";
import { configureHistory } from "./locale.ts";
import { openEntry } from "./open.ts";
import {
	type AuthorFilter,
	DEFAULT_SETTINGS,
	loadThesaurus,
	type Mode,
	render,
	type SearchArgs,
	type SearchResult,
	type Settings,
	search,
	type Thesaurus,
} from "./search.ts";

export type Question = {
	readonly qid: string;
	readonly class: string;
	readonly query: string;
	readonly mode: Mode;
	readonly author: AuthorFilter;
	readonly expect_ids: readonly number[];
	readonly expect_origin: string | null;
	readonly cursor_before: number | null;
};
export type ClassScore = { n: number; ok: number };
export type ExamScore = {
	hit1: number;
	hit5: number;
	/** Origin right, over questions whose expected entry is in the top 5: "not found" is no author error. */
	author_acc: number;
	/** Origin right over every question with an expected origin; a miss counts as wrong. */
	author_acc_all: number;
	/** Class none answered `none`. */
	none_ok_strict: number;
	/** Class none answered `none` or `weak`: no row given out as the answer. */
	none_ok: number;
	lag_ok: number;
	/** Lag questions found after the call's catch-up. */
	lag_found: number;
	/** Lag questions not found, with the uncovered tail said. */
	lag_honest: number;
	p50_ms: number;
	p95_ms: number;
	by_class: Record<string, ClassScore>;
	n: number;
};
export type ExamDetail = { qid: string; class: string; ok: boolean; rank: number; status: string; ms: number };

const USAGE = `usage:
  cli build-index <corpus> <index> [--tokenizer "unicode61 remove_diacritics 2"] [--prefix "2 3"]
  cli search <index> <corpus> "<query>" [--mode talk|work|all] [--author human|pi|any] [--limit N] [--settings JSON] [--thesaurus FILE]
  cli open <index> <corpus> <id> [--episode] [--before N] [--after N]
  cli exam <index> <corpus> <exam.json> [--settings JSON] [--thesaurus FILE] [--detail]
settings: {"variants":false} turns off word forms (~), {"thesaurus":false} the thesaurus names (~)`;

export function parseArgs(argv: readonly string[]): { positional: string[]; flags: Record<string, string> } {
	const positional: string[] = [];
	const flags: Record<string, string> = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i] ?? "";
		if (!arg.startsWith("--")) positional.push(arg);
		else if (arg === "--episode" || arg === "--detail") flags[arg.slice(2)] = "true";
		else flags[arg.slice(2)] = argv[++i] ?? "";
	}
	return { positional, flags };
}

const settingsOf = (flags: Record<string, string>): Settings =>
	flags.settings ? { ...DEFAULT_SETTINGS, ...(JSON.parse(flags.settings) as Partial<Settings>) } : DEFAULT_SETTINGS;

/** `--thesaurus FILE`: pi's `memory/thesaurus.md`; a missing file is an error here, not a quiet level off. */
function thesaurusOf(flags: Record<string, string>): Thesaurus | undefined {
	if (!flags.thesaurus) return undefined;
	const thesaurus = loadThesaurus(flags.thesaurus);
	if (thesaurus === undefined) throw new Error(`no thesaurus at ${flags.thesaurus}`);
	return thesaurus;
}

function percentile(sorted: readonly number[], p: number): number {
	if (sorted.length === 0) return 0;
	const at = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
	return Math.round((sorted[Math.max(0, at)] ?? 0) * 10) / 10;
}

const rankOf = (result: SearchResult, ids: readonly number[]): number =>
	result.hits.findIndex((hit) => ids.includes(hit.entryId) || hit.same.slice(0, 5).some((id) => ids.includes(id)));

const argsOf = (q: Question): SearchArgs => ({ query: q.query, mode: q.mode, author: q.author, limit: 5 });

/** A copy of the index rewound to `cursor`, one tool call's catch-up, then the search: what a lagging index answers. */
function lagRun(
	indexPath: string,
	corpus: string,
	q: Question,
	settings: Settings,
	thesaurus?: Thesaurus,
): SearchResult {
	const dir = mkdtempSync(join(tmpdir(), "history-lag-"));
	try {
		const copy = join(dir, "index.sqlite");
		copyFileSync(indexPath, copy);
		const ix = HistoryIndex.open(copy, corpus);
		try {
			ix.rewind(q.cursor_before ?? ix.cursor());
			ix.catchUp(CALL_BATCH);
			return search(ix, argsOf(q), settings, thesaurus);
		} finally {
			ix.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

type Verdict = { ok: boolean; rank: number; originOk: boolean | undefined; strict: boolean; honest: boolean };

function judge(q: Question, result: SearchResult): Verdict {
	const rank = rankOf(result, q.expect_ids);
	const found = rank >= 0 ? result.hits[rank] : result.hits[0];
	const originOk = q.expect_origin === null ? undefined : (found?.origin ?? null) === q.expect_origin;
	const strict = result.status === "none";
	if (q.class === "none") return { ok: strict || result.status === "weak", rank, originOk, strict, honest: false };
	const honest = rank < 0 && result.coverage.lag > 0;
	if (q.class === "lag") return { ok: rank >= 0 || honest, rank, originOk, strict, honest };
	return { ok: rank >= 0, rank, originOk, strict, honest };
}

type Tally = Record<
	| "hit1"
	| "hit5"
	| "hits"
	| "origin"
	| "origins"
	| "originFound"
	| "originsFound"
	| "none"
	| "noneStrict"
	| "nones"
	| "lag"
	| "lagFound"
	| "lagHonest"
	| "lags",
	number
>;

/** none: strictly `none`, and `none` or `weak` (no row given out as the answer). */
function countNone(tally: Tally, verdict: Verdict) {
	tally.nones++;
	tally.none += verdict.ok ? 1 : 0;
	tally.noneStrict += verdict.strict ? 1 : 0;
}

/** lag: found after the catch-up, or honestly not found with the uncovered tail said. */
function countLag(tally: Tally, verdict: Verdict) {
	tally.lags++;
	tally.lag += verdict.ok ? 1 : 0;
	tally.lagFound += verdict.rank >= 0 ? 1 : 0;
	tally.lagHonest += verdict.honest ? 1 : 0;
}

/** Origin over every question with one, and over those whose expected entry was found (a miss is no author error). */
function countOrigin(tally: Tally, { rank, originOk }: Verdict) {
	if (originOk === undefined) return;
	tally.origins++;
	tally.origin += originOk ? 1 : 0;
	if (rank < 0) return;
	tally.originsFound++;
	tally.originFound += originOk ? 1 : 0;
}

function count(tally: Tally, byClass: Record<string, ClassScore>, q: Question, verdict: Verdict) {
	const { ok, rank } = verdict;
	const add = (total: keyof Tally, good: keyof Tally, yes: boolean) => {
		tally[total]++;
		if (yes) tally[good]++;
	};
	if (q.class !== "none" && q.class !== "lag" && q.expect_ids.length > 0) {
		add("hits", "hit1", rank === 0);
		tally.hit5 += rank >= 0 ? 1 : 0;
	}
	countOrigin(tally, verdict);
	if (q.class === "none") countNone(tally, verdict);
	if (q.class === "lag") countLag(tally, verdict);
	const cls = byClass[q.class] ?? { n: 0, ok: 0 };
	byClass[q.class] = { n: cls.n + 1, ok: cls.ok + (ok ? 1 : 0) };
}

function ask(
	ix: HistoryIndex,
	indexPath: string,
	corpus: string,
	q: Question,
	settings: Settings,
	thesaurus?: Thesaurus,
): SearchResult {
	if (q.class === "lag") return lagRun(indexPath, corpus, q, settings, thesaurus);
	ix.catchUp(CALL_BATCH);
	return search(ix, argsOf(q), settings, thesaurus);
}

const ratio = (a: number, b: number) => (b === 0 ? 0 : Math.round((a / b) * 1000) / 1000);

/** Scores a question set: hit@1 and hit@5 over questions with expected ids, origin accuracy, none, lag, latency. */
export function runExam(
	indexPath: string,
	corpus: string,
	questions: readonly Question[],
	settings: Settings = DEFAULT_SETTINGS,
	thesaurus?: Thesaurus,
): { score: ExamScore; detail: ExamDetail[] } {
	const ix = HistoryIndex.open(indexPath, corpus);
	ix.db.exec("pragma wal_checkpoint(truncate)");
	const detail: ExamDetail[] = [];
	const times: number[] = [];
	const tally: Tally = {
		hit1: 0,
		hit5: 0,
		hits: 0,
		origin: 0,
		origins: 0,
		originFound: 0,
		originsFound: 0,
		none: 0,
		noneStrict: 0,
		nones: 0,
		lag: 0,
		lagFound: 0,
		lagHonest: 0,
		lags: 0,
	};
	const byClass: Record<string, ClassScore> = {};
	try {
		for (const q of questions) {
			const started = performance.now();
			const result = ask(ix, indexPath, corpus, q, settings, thesaurus);
			const ms = performance.now() - started;
			if (q.class !== "lag") times.push(ms);
			const verdict = judge(q, result);
			count(tally, byClass, q, verdict);
			const { ok, rank } = verdict;
			detail.push({ qid: q.qid, class: q.class, ok, rank, status: result.status, ms: Math.round(ms * 10) / 10 });
		}
	} finally {
		ix.close();
	}
	const sorted = [...times].sort((a, b) => a - b);
	const score: ExamScore = {
		hit1: ratio(tally.hit1, tally.hits),
		hit5: ratio(tally.hit5, tally.hits),
		author_acc: ratio(tally.originFound, tally.originsFound),
		author_acc_all: ratio(tally.origin, tally.origins),
		none_ok_strict: ratio(tally.noneStrict, tally.nones),
		none_ok: ratio(tally.none, tally.nones),
		lag_ok: ratio(tally.lag, tally.lags),
		lag_found: ratio(tally.lagFound, tally.lags),
		lag_honest: ratio(tally.lagHonest, tally.lags),
		p50_ms: percentile(sorted, 50),
		p95_ms: percentile(sorted, 95),
		by_class: byClass,
		n: questions.length,
	};
	return { score, detail };
}

function buildIndex(corpus: string, indexPath: string, flags: Record<string, string>): string {
	const started = performance.now();
	const ix = HistoryIndex.open(indexPath, corpus, {
		...(flags.tokenizer ? { tokenizer: flags.tokenizer } : {}),
		...(flags.prefix ? { prefix: flags.prefix } : {}),
	});
	try {
		const docs = ix.buildAll(Number(flags.batch ?? 5_000));
		ix.db.exec("pragma wal_checkpoint(truncate)");
		const coverage = ix.coverage();
		const ms = Math.round(performance.now() - started);
		return JSON.stringify({ ms, docs, cursor: coverage.cursor, lag: coverage.lag, bytes: statSync(indexPath).size });
	} finally {
		ix.close();
	}
}

function withIndex<T>(indexPath: string, corpus: string, work: (ix: HistoryIndex) => T): T {
	const ix = HistoryIndex.open(indexPath, corpus);
	try {
		return work(ix);
	} finally {
		ix.close();
	}
}

function searchCommand(indexPath: string, corpus: string, query: string, flags: Record<string, string>): string {
	const args: SearchArgs = {
		query,
		...(flags.mode ? { mode: flags.mode as Mode } : {}),
		...(flags.author ? { author: flags.author as AuthorFilter } : {}),
		...(flags.limit ? { limit: Number(flags.limit) } : {}),
	};
	return withIndex(indexPath, corpus, (ix) => {
		ix.catchUp(CALL_BATCH);
		return render(ix, args, search(ix, args, settingsOf(flags), thesaurusOf(flags)));
	});
}

function openCommand(indexPath: string, corpus: string, id: string, flags: Record<string, string>): string {
	return withIndex(indexPath, corpus, (ix) =>
		openEntry(ix, {
			id: Number(id),
			episode: flags.episode === "true",
			...(flags.before ? { before: Number(flags.before) } : {}),
			...(flags.after ? { after: Number(flags.after) } : {}),
		}),
	);
}

function examCommand(indexPath: string, corpus: string, file: string, flags: Record<string, string>): string {
	const questions = JSON.parse(readFileSync(file, "utf8")) as Question[];
	const { score, detail } = runExam(indexPath, corpus, questions, settingsOf(flags), thesaurusOf(flags));
	return JSON.stringify(flags.detail === "true" ? { ...score, detail } : score, null, 1);
}

const COMMANDS: Record<string, (a: string, b: string, c: string, flags: Record<string, string>) => string> = {
	search: searchCommand,
	open: openCommand,
	exam: examCommand,
};

export function main(argv: readonly string[]): string {
	configureHistory({
		...(process.env.PI_TIMEZONE === undefined ? {} : { timeZone: process.env.PI_TIMEZONE }),
		...(process.env.PI_HISTORY_OWNER === undefined ? {} : { owner: process.env.PI_HISTORY_OWNER }),
	});
	const { positional, flags } = parseArgs(argv);
	const [command = "", a = "", b = "", c] = positional;
	if (command === "build-index" && a && b) return buildIndex(a, b, flags);
	const run = COMMANDS[command];
	if (run !== undefined && a && b && c !== undefined) return run(a, b, c, flags);
	throw new Error(USAGE);
}

if (import.meta.url === `file://${process.argv[1]}`) {
	try {
		process.stdout.write(`${main(process.argv.slice(2))}\n`);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}
