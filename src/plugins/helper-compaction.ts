import { createHash } from "node:crypto";
import { normalize } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	AssistantEntry,
	type CommitObservation,
	type CommitPublication,
	CompactionEntry,
	type ConversationId,
	type Cursor,
	defineDoc,
	type EntryId,
	type EntryRecord,
	type Harness,
	ToolResultEntry,
	type Tx,
} from "@earendil-works/pi-durable";
import { ChatInfo, topic } from "../channel/docs.ts";
import { withdrawnNotice, withdrawnStarts } from "../format/withdrawn.ts";
import { LaneMap } from "../lanes/docs.ts";
import { errorSummary } from "../runtime/log.ts";
import type { PluginContext } from "./load.ts";

export type LineRange = [number, number];
export type SkillPart = { totalLines: number; ranges: LineRange[] };
const DEFAULT_COMPACTION_LIMIT = 3;
const DEFAULT_DENSITY_MIN_COMPACTIONS = 10;
const DEFAULT_DENSITY_RESPONSES = 30;
const DEFAULT_DENSITY_PERCENT = 30;
/** `tg.helper` (helper-task.ts); duplicated as a literal so this module never imports the task's whole dependency tree. */
const HELPER_TASK_KIND = "tg.helper";

/**
 * Read skills and the compaction-loop guard of one conversation. `reads` maps the SKILL.md path to its skill name only
 * when every line was read in this conversation; `parts` tracks the line ranges of partial reads. Both are conversation
 * state, not transcript, so they survive every compaction. `helper` scopes the filter to helper-owned conversations.
 * `stopped` is set once the guard fires.
 */
export const SkillReads = defineDoc<{
	reads: Record<string, string>;
	parts: Record<string, SkillPart>;
	helper: boolean;
	stopped?: string;
	/** Working tree changes recorded before bash observations moved into tool results. */
	productive?: Record<string, string>;
	pulse?: HelperPulse;
}>({
	kind: "tg.skill-reads",
	version: 2,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ reads: {}, parts: {}, helper: false }),
	migrate: (value) => {
		const stopped = (value as { stopped?: unknown }).stopped;
		return {
			reads: {},
			parts: {},
			helper: false,
			...(typeof stopped === "string" ? { stopped } : {}),
		};
	},
});

type TranscriptItem = Pick<EntryRecord, "kind" | "model">;
type ToolResultMessage = {
	role?: unknown;
	toolCallId?: unknown;
	toolName?: unknown;
	isError?: unknown;
	content?: unknown;
	details?: { helperWorktreeChanged?: unknown };
};
type RunScan = {
	compactions: number;
	reset: boolean;
	pendingBash: Set<string>;
};

/** The one tool-result message of an entry, structurally read because tests and replay use the same stored JSON. */
function toolResultMessage(entry: TranscriptItem): ToolResultMessage | undefined {
	if (!ToolResultEntry.is(entry as EntryRecord)) return undefined;
	return (entry.model ?? []).find((message) => (message as ToolResultMessage).role === "toolResult") as
		| ToolResultMessage
		| undefined;
}

/** Tool calls of an assistant entry; the result entry itself does not repeat the call's arguments. */
function assistantCalls(entry: TranscriptItem): { id: string; name: string; args: unknown }[] {
	if (!AssistantEntry.is(entry as EntryRecord)) return [];
	return (entry.model ?? []).flatMap((message) => {
		const content = (message as { role?: unknown; content?: unknown }).content;
		if ((message as { role?: unknown }).role !== "assistant" || !Array.isArray(content)) return [];
		return (content as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown }[]).flatMap((block) =>
			block.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string"
				? [{ id: block.id, name: block.name, args: block.arguments }]
				: [],
		);
	});
}

/** Shell text with quoted and backslash-escaped spans blanked: their contents are arguments, never command names. */
function unquotedShellText(command: string): string {
	return command.replace(/'[^']*'|"(?:\\.|[^"\\])*"|\\./gs, " ");
}

/** A git invocation in command position, with common global options skipped; `git diff commit` is not a commit. */
function visibleGitCommit(command: string): boolean {
	return /(^|[;&|()\n])\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:command\s+|builtin\s+)?git(?:\s+(?:-C\s+\S+|-c\s+\S+|--git-dir\s+\S+|--work-tree\s+\S+|--namespace\s+\S+|--\S+))*\s+commit(?:\s|$)/.test(
		command,
	);
}

/** A successful bash commit is a productive record even when the working tree stamp was not observed (old transcripts). */
function gitCommitCommand(args: unknown): boolean {
	const command = (args as { command?: unknown } | undefined)?.command;
	return (
		typeof command === "string" &&
		!/(?:^|[\s'"])(?:--dry-run|--help|-h)(?=$|[\s'";&|()<>])/.test(command) &&
		visibleGitCommit(unquotedShellText(command))
	);
}

function scanAssistant(entry: TranscriptItem, state: RunScan): void {
	for (const call of assistantCalls(entry)) {
		if (!state.pendingBash.delete(call.id)) continue;
		if (call.name === "bash" && gitCommitCommand(call.args)) state.reset = true;
	}
}

type HelperPulse = {
	through?: number;
	lastProgress?: number;
	seen: Record<string, true>;
	readPaths: Record<string, string>;
};

function rememberReadCalls(entry: EntryRecord, pulse: HelperPulse): void {
	for (const call of assistantCalls(entry)) {
		const path = (call.args as { path?: unknown } | undefined)?.path;
		if (call.name === "read" && typeof path === "string" && path.trim() !== "") {
			pulse.readPaths[`read:${call.id}`] = normalize(normalizeReadPath(path));
		}
	}
}

function resultFingerprint(
	entry: EntryRecord,
	result: ToolResultMessage,
	path: string | undefined,
): string | undefined {
	if (!ToolResultEntry.is(entry) || !Array.isArray(result.content)) return undefined;
	// The last block is the harness's diagnostics when present. It is separate from the tool's actual output.
	const blocks = entry.data?.diagnostics?.length > 0 ? result.content.slice(0, -1) : result.content;
	const output = blocks.map((block) =>
		block?.type === "text" && typeof block.text === "string" ? { type: "text", text: block.text.trim() } : block,
	);
	const hasOutput = output.some((block) => (block?.type === "text" ? block.text !== "" : block?.type === "image"));
	if (!hasOutput && path === undefined) return undefined;
	return createHash("sha256")
		.update(JSON.stringify([result.toolName, path ?? null, output]))
		.digest("hex");
}

function observeResult(entry: EntryRecord, pulse: HelperPulse): void {
	const result = toolResultMessage(entry);
	if (result === undefined || typeof result.toolCallId !== "string") return;
	const key = `read:${result.toolCallId}`;
	const path = result.toolName === "read" ? pulse.readPaths[key] : undefined;
	delete pulse.readPaths[key];
	if (result.isError === true) return;
	const fingerprint = resultFingerprint(entry, result, path);
	if (fingerprint === undefined || pulse.seen[fingerprint] === true) return;
	pulse.seen[fingerprint] = true;
	pulse.lastProgress = entry.id;
}

/** Replay new immutable entries in order. The cursor and fingerprints commit together, including on restart. */
async function scanHelperPulse(tx: Tx, conversationId: ConversationId, pulse: HelperPulse): Promise<void> {
	const query = {
		conversationId,
		minEntryId: pulse.through as EntryId | undefined,
		order: "ascending" as const,
	};
	let cursor: Cursor | undefined;
	do {
		const page = await tx.scanEntries(query, 100, cursor);
		for (const entry of page.items) {
			if (entry.id === pulse.through) continue;
			rememberReadCalls(entry, pulse);
			observeResult(entry, pulse);
			pulse.through = entry.id;
		}
		cursor = page.next;
	} while (cursor !== undefined);
}

function scanToolResult(entry: TranscriptItem, state: RunScan, productive: Readonly<Record<string, string>>): void {
	const result = toolResultMessage(entry);
	if (result === undefined || result.isError === true) return;
	if (result.toolName === "write" || result.toolName === "edit") {
		state.reset = true;
		return;
	}
	if (result.toolName !== "bash" || typeof result.toolCallId !== "string") return;
	const changed = result.details?.helperWorktreeChanged;
	if (typeof changed === "boolean") {
		state.reset = changed;
		return;
	}
	if (productive[result.toolCallId] !== undefined) {
		state.reset = true;
		return;
	}
	state.pendingBash.add(result.toolCallId);
}

/** Scan one descending entry into the read-only compaction run state. */
function scanRunEntry(
	entry: TranscriptItem,
	state: RunScan,
	productive: Readonly<Record<string, string>>,
	advanced = false,
): void {
	state.reset ||= advanced;
	if (state.reset) return;
	if (CompactionEntry.is(entry as EntryRecord)) state.compactions += 1;
	scanAssistant(entry, state);
	scanToolResult(entry, state, productive);
}

/**
 * Length of a descending compaction run. Reads, `history_*` and read-only bash calls do not reset it; only a successful
 * `write`/`edit`, a successful `git commit`, or a bash call proven to change the working tree does.
 */
export function compactionRunLength(
	items: readonly TranscriptItem[],
	limit = DEFAULT_COMPACTION_LIMIT,
	productive: Readonly<Record<string, string>> = {},
): number {
	const state: RunScan = { compactions: 0, reset: false, pendingBash: new Set() };
	for (const entry of items) {
		scanRunEntry(entry, state, productive);
		if (state.reset || state.compactions >= limit) break;
	}
	return state.compactions;
}

/** Compactions and assistant answers in the latest answer window, scanned descending. */
export function compactionDensity(
	items: readonly TranscriptItem[],
	responseWindow = DEFAULT_DENSITY_RESPONSES,
): { compactions: number; responses: number } {
	let compactions = 0;
	let responses = 0;
	for (const entry of items) {
		if (AssistantEntry.is(entry as EntryRecord)) responses += 1;
		else if (CompactionEntry.is(entry as EntryRecord)) compactions += 1;
		if (responses >= responseWindow) break;
	}
	return { compactions, responses };
}

type GuardConfig = {
	limit: number;
	densityMinCompactions: number;
	densityResponses: number;
	densityPercent: number;
};
type GuardScan = {
	compactions: number;
	densityCompactions: number;
	densityResponses: number;
};

function scanDensityEntry(entry: EntryRecord, scan: { compactions: number; responses: number }, window: number): void {
	if (scan.responses >= window) return;
	if (AssistantEntry.is(entry)) scan.responses += 1;
	else if (CompactionEntry.is(entry)) scan.compactions += 1;
}

/** Whether the answer window is full, or the density is already high even if every missing slot were an answer. */
function densitySettled(scan: { compactions: number; responses: number }, config: GuardConfig): boolean {
	return (
		scan.responses >= config.densityResponses ||
		scan.compactions * 100 > config.densityPercent * config.densityResponses
	);
}

/** Scan the tail once for both independent stop conditions: the unproductive run and the compaction density window. */
async function scanGuardEntries(
	tx: Tx,
	conversationId: ConversationId,
	config: GuardConfig,
	productive: Readonly<Record<string, string>>,
	lastProgress: number | undefined,
): Promise<GuardScan> {
	const run: RunScan = { compactions: 0, reset: false, pendingBash: new Set() };
	const density = { compactions: 0, responses: 0 };
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await tx.scanEntries({ conversationId, order: "descending" }, 100, cursor);
		for (const entry of page.items) {
			scanRunEntry(entry, run, productive, entry.id === lastProgress);
			scanDensityEntry(entry, density, config.densityResponses);
		}
		const runSettled = run.reset || run.compactions >= config.limit;
		if ((densitySettled(density, config) && runSettled) || page.next === undefined) break;
		cursor = page.next;
	}
	return { compactions: run.compactions, densityCompactions: density.compactions, densityResponses: density.responses };
}

function stopRunText(compactions: number): string {
	return (
		`${compactions} compactions in a row without progress (new tool results or a productive write); ` +
		"the helper was stuck in a compaction loop, so it was stopped."
	);
}

function stopDensityText(compactions: number, responses: number, percent: number): string {
	const actual = responses === 0 ? 0 : Math.round((compactions / responses) * 100);
	return (
		`${compactions} compactions across ${responses} helper answers (${actual}%, over the ${percent}% limit); ` +
		"the helper was spending most of its turns on compactions, so it was stopped."
	);
}

/**
 * The guard is a helper concern: only a conversation owned by a `tg.helper` task is watched, so pi's own long
 * conversations (which compact across ordinary chat turns with no tool calls) are never touched.
 */
export async function helperOwner(tx: Tx, conversationId: ConversationId) {
	const record = await tx.conversation(conversationId);
	const ownerTaskId = record?.owner?.taskId;
	if (ownerTaskId === undefined) return undefined;
	const owner = await tx.task(ownerTaskId);
	return owner?.kind === HELPER_TASK_KIND ? owner : undefined;
}

export async function isHelperChild(tx: Tx, conversationId: ConversationId): Promise<boolean> {
	return (await helperOwner(tx, conversationId)) !== undefined;
}

/** The guard stop reason for one transcript scan, or undefined when neither independent condition is met. */
function guardStopReason(scan: GuardScan, config: GuardConfig): string | undefined {
	if (scan.compactions >= config.limit) return stopRunText(scan.compactions);
	if (
		config.densityMinCompactions > 0 &&
		scan.densityResponses > 0 &&
		scan.densityCompactions >= config.densityMinCompactions &&
		scan.densityCompactions * 100 > config.densityPercent * scan.densityResponses
	) {
		return stopDensityText(scan.densityCompactions, scan.densityResponses, config.densityPercent);
	}
	return undefined;
}

/**
 * Re-check one conversation after a compaction entry is durable. The check deliberately reads the transcript in a new
 * commit instead of the read tool: read errors, reads that never happened, and compactions without any tool all reach it.
 */
async function guardCompaction(
	harness: Harness,
	conversationId: ConversationId,
	config: GuardConfig,
	telegram: PluginContext["telegram"],
): Promise<void> {
	if (config.limit <= 0) return;
	const stopped = await harness.commit(async (tx) => {
		const owner = await helperOwner(tx, conversationId);
		if (owner === undefined) return undefined;
		const doc = await tx.doc(SkillReads, conversationId);
		doc.helper = true;
		if (doc.stopped !== undefined) return undefined;
		doc.pulse ??= { seen: {}, readPaths: {} };
		await scanHelperPulse(tx, conversationId, doc.pulse);
		const scan = await scanGuardEntries(tx, conversationId, config, doc.productive ?? {}, doc.pulse.lastProgress);
		doc.stopped = guardStopReason(scan, config);
		return doc.stopped === undefined ? undefined : { parent: owner.conversationId, task: owner.id };
	}, BACKGROUND_CONTEXT);
	if (stopped === undefined) return;
	const handle = await harness.conversation(conversationId, BACKGROUND_CONTEXT);
	if (handle === undefined) return;
	const result = await handle.abort(BACKGROUND_CONTEXT);
	const notice = withdrawnNotice(withdrawnStarts(result, conversationId));
	if (notice === undefined) return;

	// The durable helper report can wake as soon as Durable settles the child. Send this separate notice only once
	// the abort returns its exact list, to the originating allowed chat, never to a silent lane's Telegram chat.
	if ((await harness.snapshot(LaneMap, BACKGROUND_CONTEXT))?.sh === Number(stopped.parent)) return;
	const chat = await harness.snapshot(ChatInfo, stopped.parent, BACKGROUND_CONTEXT);
	if (chat !== undefined && telegram.canNotify?.(chat.chatId) === true) {
		await telegram.port().sendMessage(chat.chatId, `Helper h${stopped.task} stopped.\n${notice}`, topic(chat.threadId));
	}
}

/** Compaction conversations of one stored commit. */
function compactionConversations(publication: Pick<CommitPublication, "changes">): ConversationId[] {
	const ids = new Set<ConversationId>();
	for (const change of publication.changes) {
		if (change.type === "entry" && CompactionEntry.is(change.value)) ids.add(change.value.conversationId);
	}
	return [...ids];
}

/** Observe stored commits and run the guard exactly where compaction completion becomes durable. */
export function watchCompactionGuard(ctx: PluginContext, config: GuardConfig): void {
	let observation: CommitObservation | undefined;
	const states = new Map<ConversationId, { running: boolean; queued: boolean }>();
	ctx.onHarness((harness) => {
		const run = async (conversationId: ConversationId, state: { running: boolean; queued: boolean }) => {
			do {
				state.queued = false;
				await guardCompaction(harness, conversationId, config, ctx.telegram).catch((error) => {
					ctx.log.warn("compaction_guard_error", { conversationId, error: errorSummary(error) });
				});
			} while (state.queued);
			states.delete(conversationId);
		};
		const schedule = (conversationId: ConversationId) => {
			const state = states.get(conversationId) ?? { running: false, queued: false };
			if (state.running) {
				state.queued = true;
				return;
			}
			state.running = true;
			states.set(conversationId, state);
			queueMicrotask(() => void run(conversationId, state));
		};
		observation = harness.observeCommits({
			advance: (publication) => {
				for (const conversationId of compactionConversations(publication)) schedule(conversationId);
			},
			end: () => undefined,
		});
	});
	ctx.onClose(() => observation?.detach());
}

function parseInteger(
	ctx: Pick<PluginContext, "env" | "problem">,
	name: string,
	fallback: number,
	max: number,
): number {
	const raw = ctx.env[name]?.trim();
	if (!raw) return fallback;
	if (/^\d{1,4}$/.test(raw) && Number(raw) <= max) return Number(raw);
	ctx.problem(`${name}=${raw} is not a whole number from 0 to ${max}; using ${fallback}`);
	return fallback;
}

export function parseGuardConfig(ctx: Pick<PluginContext, "env" | "problem">): GuardConfig {
	return {
		limit: parseInteger(ctx, "PI_HELPER_COMPACTION_LIMIT", DEFAULT_COMPACTION_LIMIT, 99),
		densityMinCompactions: parseInteger(ctx, "PI_HELPER_COMPACTION_DENSITY_MIN", DEFAULT_DENSITY_MIN_COMPACTIONS, 999),
		densityResponses: parseInteger(ctx, "PI_HELPER_COMPACTION_DENSITY_RESPONSES", DEFAULT_DENSITY_RESPONSES, 999),
		densityPercent: parseInteger(ctx, "PI_HELPER_COMPACTION_DENSITY_PERCENT", DEFAULT_DENSITY_PERCENT, 100),
	};
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** The read tool's plain-space fallback. A leading `@` is a literal character in Durable 1.11. */
export function normalizeReadPath(path: string): string {
	return path.replace(UNICODE_SPACES, " ");
}
