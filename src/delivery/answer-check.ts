import type { Context } from "@earendil-works/chord/context";
import {
	AssistantEntry,
	type NextTaskState,
	type RunningTask,
	type TaskRuntime,
	UserEntry,
} from "@earendil-works/pi-durable";
import { DELIVERED_RING_SIZE, Delivered } from "../channel/docs.ts";
import type { AnswerTurn } from "../channel/hooks.ts";
import { errorSummary } from "../runtime/log.ts";
import { finalReplyText } from "./final-text.ts";
import type { DeliverInput, DeliverState, DeliveryDeps, SendState } from "./types.ts";

type Runtime = TaskRuntime<DeliverInput, DeliverState, null, object>;
type Next = NextTaskState<DeliverState, null>;
type Task = RunningTask<DeliverInput, SendState, null>;
export type CheckJob = { task: Task; runtime: Runtime; context: Context; deps: DeliveryDeps };

/** Entry kind of a rewrite request (kept from the first owner-side version, so older transcripts read the same). */
export const ANSWER_CHECK_ENTRY = "tg.reply-format";
const SCAN_PAGE = 100;
const SCAN_PAGES = 10;

/** The text parts of a message's content. */
export function inputText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) =>
			(part as { type?: unknown })?.type === "text" && typeof (part as { text?: unknown }).text === "string"
				? (part as { text: string }).text
				: "",
		)
		.join("\n");
}

type TurnInputs = { readonly inputs: string[]; readonly rewritten: boolean };
type ScannedEntry = { readonly kind: string; readonly model?: readonly { role?: string; content?: unknown }[] };

/** Adds a page's user inputs (newest first) until the previous final answer, which ends the turn. */
function readPage(items: readonly ScannedEntry[], inputs: string[]): { done: boolean; rewritten: boolean } {
	let rewritten = false;
	for (const entry of items) {
		const message = entry.model?.[0];
		if (entry.kind === AssistantEntry.kind && finalReplyText(message as never) !== undefined)
			return { done: true, rewritten };
		if (entry.kind === ANSWER_CHECK_ENTRY) rewritten = true;
		else if (entry.kind === UserEntry.kind && message?.role === "user") inputs.push(inputText(message.content));
	}
	return { done: false, rewritten };
}

/**
 * The user inputs since the previous final answer, newest first, and whether a rewrite request is among them (another
 * delivery task already asked). Undefined when the history could not be read to its boundary: hooks are then skipped.
 */
async function turnInputs(job: CheckJob, answerId: number): Promise<TurnInputs | undefined> {
	const inputs: string[] = [];
	let rewritten = false;
	try {
		let cursor: unknown;
		for (let page = 0; page < SCAN_PAGES; page++) {
			const got = await job.runtime.entries(
				{ maxEntryId: (answerId - 1) as never, order: "descending" },
				SCAN_PAGE,
				cursor as never,
				job.context,
			);
			const page = readPage(got.items as unknown as readonly ScannedEntry[], inputs);
			if (page.rewritten) rewritten = true;
			if (page.done || got.next === undefined) return { inputs, rewritten };
			cursor = got.next;
		}
		job.deps.log.warn("answer_check_history_incomplete", { entry: answerId });
	} catch (error) {
		if (job.runtime.signal.aborted) throw error;
		job.deps.log.warn("answer_check_history_failed", { entry: answerId, error: errorSummary(error) });
	}
	return undefined;
}

function turnOf(job: CheckJob, text: string, inputs: readonly string[]): AnswerTurn {
	return {
		text,
		conversationId: job.runtime.conversationId as number,
		chatId: job.task.input.chatId,
		requestId: job.task.input.requestId,
		input: inputText(job.task.input.content),
		inputs,
	};
}

/** True when a `keepQuiet` hook keeps this answer unsent. Only before anything was sent and without a preview. */
export async function quietAnswer(job: CheckJob, state: SendState, text: string): Promise<boolean> {
	const hooks = job.deps.hooks;
	if (hooks === undefined || !hooks.asksQuiet || state.outcome.kind !== "answer") return false;
	// A rewritten answer always goes out; a checked one may still be quiet (the check passed or did not apply).
	if (state.answerCheck?.retried === true || state.preview !== undefined || state.sent > 0) return false;
	const turn = await turnInputs(job, state.outcome.entryId);
	// An answer to a rewrite request (this task's or another's) always goes out.
	return turn !== undefined && !turn.rewritten && hooks.keepQuiet(turnOf(job, text, turn.inputs));
}

/**
 * Ask the `checkAnswer` hooks once about the final answer. A rule broken the first time sends the request to the agent
 * as a follow-up and continues with its new answer; the new answer is checked again but goes out as it is. Returns the
 * state to send from, or undefined when the task stopped (aborted while waiting).
 */
export async function checkAnswer(
	job: CheckJob,
	state: SendState,
	answerText: (entryId: number) => Promise<string>,
	save: (state: SendState) => Promise<void>,
): Promise<SendState | undefined> {
	const hooks = job.deps.hooks;
	if (state.outcome.kind !== "answer" || state.sent > 0 || state.inFlight !== undefined) return state;
	if (state.answerCheck?.request !== undefined) {
		const next = await rewrite(job, state, save);
		if (next === undefined || next.outcome.kind !== "answer") return next;
		state = next;
	}
	if (hooks === undefined || !hooks.checksAnswers || state.answerCheck?.checked === true) return state;
	const verdict = await askHooks(job, state, answerText);
	if (verdict.kind === "unknown") return state;
	if (verdict.kind === "pass") return { ...state, answerCheck: { checked: true } };
	const pending: SendState = { ...state, answerCheck: { request: verdict.request } };
	await save(pending);
	job.deps.log.info("answer_check_rewrite", { entry: verdict.entryId, ...rulesField(verdict.rules) });
	return checkAnswer(job, pending, answerText, save);
}

type Verdict =
	| { kind: "unknown" }
	| { kind: "pass" }
	| { kind: "rewrite"; request: string; entryId: number; rules: readonly string[] | undefined };

/** Rewrite, pass (also a second failure, which goes out as it is), or unknown when the turn could not be read. */
async function askHooks(
	job: CheckJob,
	state: SendState,
	answerText: (entryId: number) => Promise<string>,
): Promise<Verdict> {
	const hooks = job.deps.hooks;
	if (hooks === undefined || state.outcome.kind !== "answer") return { kind: "unknown" };
	const entryId = state.outcome.entryId;
	const turn = await turnInputs(job, entryId);
	if (turn === undefined) return { kind: "unknown" };
	const rewriteTurn = state.answerCheck?.retried === true || turn.rewritten;
	const text = await answerText(entryId);
	const found = hooks.checkAnswer({ ...turnOf(job, text, turn.inputs), rewrite: rewriteTurn });
	if (found === undefined) return { kind: "pass" };
	if (rewriteTurn) {
		job.deps.log.warn("answer_check_second_failure", { entry: entryId, ...rulesField(found.rules) });
		return { kind: "pass" };
	}
	return { kind: "rewrite", request: found.request, entryId, rules: found.rules };
}

function rulesField(rules: readonly string[] | undefined): { rules?: readonly string[] } {
	return rules === undefined ? {} : { rules };
}

/** Send the rewrite request and move the delivery to the new answer, claiming it in `Delivered` like any answer. */
async function rewrite(job: CheckJob, state: SendState, save: (state: SendState) => Promise<void>) {
	if (state.outcome.kind !== "answer") return state;
	const request = state.answerCheck?.request ?? "";
	const id = job.runtime.conversationId;
	const original = state.outcome.entryId;
	const conversation = await job.runtime.conversation(id, job.context);
	const submission = await conversation?.submit(
		{
			type: "input",
			requestId: `tg:reply-format:${job.task.id}:${original}`,
			content: request,
			entry: { kind: ANSWER_CHECK_ENTRY },
			whenBusy: "followUp",
		},
		job.context,
	);
	const settled = await submission?.wait(job.context);
	if (
		settled?.status !== "done" ||
		settled.type !== "input" ||
		settled.answer === undefined ||
		settled.answer === original
	) {
		const fallback: SendState = { ...state, answerCheck: { checked: true } };
		job.deps.log.warn("answer_check_rewrite_unanswered", { entry: original });
		await save(fallback);
		return fallback;
	}
	let next: SendState | undefined;
	await job.runtime.commit(async (tx): Promise<Next> => {
		const delivered = await tx.doc(Delivered, id);
		const claimed = delivered.answers[String(original)];
		if (claimed?.taskId === job.task.id) claimed.state = "sent"; // resolved without sending, as a quiet answer
		const entryId = settled.answer as number;
		const key = String(entryId);
		const claim = delivered.answers[key];
		const kind = claim !== undefined && claim.taskId !== job.task.id ? "shared" : "answer";
		if (claim === undefined) {
			delivered.answers[key] = { taskId: job.task.id as number, state: "sending" };
			delivered.order.push(entryId);
			while (delivered.order.length > DELIVERED_RING_SIZE) delete delivered.answers[String(delivered.order.shift())];
		}
		next = { ...state, outcome: { kind, entryId }, answerCheck: { retried: true } };
		return { status: "running", checkpoint: next };
	}, job.context);
	return next;
}
