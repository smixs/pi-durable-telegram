import type { Context } from "@earendil-works/chord/context";
import {
	type ConversationId,
	type EntryId,
	LiveDoc,
	type NextTaskState,
	type RunningTask,
	type SettledSubmissionRecord,
	type Submission,
	type SubmissionDraft,
	type SubmissionId,
	type TaskRuntime,
	type Tx,
	type UserInput,
} from "@earendil-works/pi-durable";
import { DELIVERED_RING_SIZE, Delivered, StopResume } from "../channel/docs.ts";
import { LiveTracker } from "./live-frame.ts";
import { trimDetail } from "./outcome.ts";
import { backgroundLabel, type IndicatorSettings, indicatorSettings, PreviewStreamer } from "./preview.ts";
import type { DeliverInput, DeliverState, DeliveryDeps, Outcome, SendState, WaitState } from "./types.ts";
import { TypingPulse } from "./typing.ts";

type Runtime = TaskRuntime<DeliverInput, DeliverState, null, object>;
type Running = RunningTask<DeliverInput, DeliverState, null>;
type Next = NextTaskState<DeliverState, null>;

/**
 * Phase `wait`: submit the message (idempotent by request id), stream the run into a preview while it is this
 * message's run, wait for the submission to settle, then claim the answer and move to `send` in one commit.
 */
export async function waitPhase(
	task: RunningTask<DeliverInput, WaitState, null>,
	runtime: Runtime,
	context: Context,
	deps: DeliveryDeps,
): Promise<void> {
	const conversation = await runtime.conversation(runtime.conversationId, context);
	if (conversation === undefined) {
		await runtime.commit(() => terminal(), context);
		return;
	}
	const resubmit = task.state.checkpoint.resubmit;
	const requestId = resubmit === undefined ? task.input.requestId : `${task.input.requestId}:resume:${resubmit}`;
	const input = task.input;
	const ownerInput = isOwner(input);
	const draft = {
		type: "input" as const,
		content: input.content as UserInput,
		requestId,
		whenBusy: input.whenBusy ?? "steer",
	};
	const harness = deps.harness();
	const whenBusy = ownerInput ? ownerWhenBusy(deps) : undefined;
	const submissionId = await harness.commit(
		(tx) => (whenBusy === undefined ? conversation.admit(tx, draft) : admitOwner(tx, conversation, draft, whenBusy)),
		context,
	);
	const submission = await harness.submission(submissionId, context);
	if (submission === undefined) throw new Error("Admitted Telegram submission is missing");
	if (task.state.checkpoint.submissionId === undefined) {
		await runtime.commit((_tx, current) => running({ ...waitOf(current), submissionId: submission.id }), context);
	}
	const settled = await streamUntilSettled(task, submission, runtime, context, deps);
	await runtime.commit((tx, current) => decide(tx, current, settled, runtime), context);
}

/**
 * T2586 (R302-2): how an owner's message joins a run that answers no owner message yet (a reminder, an internal task,
 * an intake item), from the setting `PI_OWNER_WHEN_BUSY`:
 * - `steer` (default): into that run at its next tool boundary. The run's answer is the owner's: the owner's delivery
 *   claims it, so it goes out once, in reply to the owner's message, checked as an answer to the owner; the other
 *   inputs' deliveries take it as `shared` and send nothing of their own.
 * - `followUp`: after that run ends, in a run of its own (0.3.9-lanes.12 to .13).
 * Another value keeps the default and is logged once as `warn owner_steer_setting_invalid`.
 */
export const OWNER_WHEN_BUSY_DEFAULT = "steer";
export function ownerWhenBusySetting(env: Readonly<Record<string, string | undefined>>): {
	mode: "steer" | "followUp";
	problem?: string;
} {
	const raw = env.PI_OWNER_WHEN_BUSY?.trim() ?? "";
	if (raw === "") return { mode: OWNER_WHEN_BUSY_DEFAULT };
	if (raw === "steer" || raw === "followUp") return { mode: raw };
	return { mode: OWNER_WHEN_BUSY_DEFAULT, problem: `PI_OWNER_WHEN_BUSY=${raw.slice(0, 40)} (steer | followUp)` };
}

/** Settings problems already logged by this process: each is logged once, not on every message. */
const reportedSettings = new Set<string>();
function ownerWhenBusy(deps: DeliveryDeps): "steer" | "followUp" {
	const { mode, problem } = ownerWhenBusySetting(deps.env ?? process.env);
	if (problem !== undefined && !reportedSettings.has(problem)) {
		reportedSettings.add(problem);
		deps.log?.warn("owner_steer_setting_invalid", { problem });
	}
	return mode;
}

type Admitting = { readonly id: ConversationId; admit(tx: Tx, draft: SubmissionDraft): Promise<SubmissionId> };

/** Admit an owner's message as a steer or a follow-up (T2586) and keep it in `Delivered.owners` until it decides. */
async function admitOwner(
	tx: Tx,
	conversation: Admitting,
	draft: SubmissionDraft & { type: "input" },
	whenBusy: "steer" | "followUp",
): Promise<SubmissionId> {
	const live = await tx.doc(LiveDoc, conversation.id);
	const delivered = await tx.doc(Delivered, conversation.id);
	// A run that answers an owner's message takes the next one as a steer. Into another run (a reminder, an internal
	// task) the owner's message steers too, unless `PI_OWNER_WHEN_BUSY=followUp` gives it a run of its own.
	const steer = whenBusy === "steer" || (await answersOwner(tx, live.run?.inputs ?? []));
	const id = await conversation.admit(tx, { ...draft, whenBusy: steer ? ("steer" as const) : ("followUp" as const) });
	// Whichever run answers this message, its answer is the owner's: other inputs' deliveries leave it to this one.
	markOwner(delivered, Number(id));
	return id;
}

/** Whether a run's inputs hold a Telegram message (its answer goes to the owner). */
async function answersOwner(tx: Tx, inputs: readonly SubmissionId[]): Promise<boolean> {
	for (const id of inputs) {
		if ((await tx.submission(id))?.requestId?.startsWith("tg:") === true) return true;
	}
	return false;
}

/** An owner's message: from the owner's chat with the main bot (a second bot's lane carries `laneBotId`). */
function isOwner(input: DeliverInput): boolean {
	return input.messageId !== undefined && input.laneBotId === undefined && input.requestId.startsWith("tg:");
}

/** Owner submissions kept in `Delivered.owners` at most (the oldest leave first); each leaves when its delivery decides. */
export const OWNER_RING_SIZE = 50;
function markOwner(delivered: { owners?: number[] }, id: number): void {
	delivered.owners ??= [];
	if (delivered.owners.includes(id)) return;
	delivered.owners.push(id);
	while (delivered.owners.length > OWNER_RING_SIZE) delivered.owners.shift();
}

function forgetOwner(delivered: { owners?: number[] }, id: number): void {
	const at = delivered.owners?.indexOf(id) ?? -1;
	if (at >= 0) delivered.owners?.splice(at, 1);
}

/** Whether an owner submission still waiting for its delivery settled with `answer`: then the answer is the owner's. */
async function ownerShares(tx: Tx, delivered: { owners?: number[] }, answer: EntryId): Promise<boolean> {
	for (const id of delivered.owners ?? []) {
		const record = await tx.submission(id as never);
		if (record?.status === "done" && Number(record.answer) === Number(answer)) return true;
	}
	return false;
}

/**
 * T2585: one indicator per run. A run's owner-message delivery shows it; otherwise the first background delivery seen
 * in that run. Keyed by the run's first input; a delivery gives its runs up when it stops streaming.
 */
const runIndicators = new Map<string, { taskId: number; owner: boolean }>();

function leadsRun(run: string | undefined, taskId: number, owner: boolean): boolean {
	const current = runIndicators.get(run as string);
	if (current === undefined || current.taskId === taskId || (owner && !current.owner)) {
		runIndicators.set(run as string, { taskId, owner });
		return true;
	}
	return false;
}

function releaseRuns(taskId: number): void {
	for (const [run, lead] of runIndicators) {
		if (lead.taskId === taskId) runIndicators.delete(run);
	}
}

/** Settings problems already logged by this process: each is logged once, not on every delivery. */
const reportedProblems = new Set<string>();

function indicatorOf(deps: DeliveryDeps): IndicatorSettings {
	const { settings, problems } = indicatorSettings(deps.indicatorEnv ?? process.env);
	for (const problem of problems) {
		if (reportedProblems.has(problem)) continue;
		reportedProblems.add(problem);
		deps.log?.warn("indicator_setting_invalid", { problem });
	}
	return settings;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: ported as it runs on the live install; kept flat to stay comparable
async function streamUntilSettled(
	task: RunningTask<DeliverInput, WaitState, null>,
	submission: Submission,
	runtime: Runtime,
	context: Context,
	deps: DeliveryDeps,
): Promise<SettledSubmissionRecord> {
	const port = deps.port();
	const { chatId, messageId, whenBusy, laneBotId, threadId } = task.input;
	// A run without an owner's message in the owner's lane (reminder, internal task, intake, helper report) shows typing
	// and a labeled draft with the tool hint, never answer text and never a message (T2585), unless the setting turns
	// it off. A second bot's lane is as before.
	const indicator = indicatorOf(deps);
	const background =
		indicator.background &&
		messageId === undefined &&
		laneBotId === undefined &&
		task.state.checkpoint.preview === undefined;
	if (
		!background &&
		messageId === undefined &&
		whenBusy === "followUp" &&
		task.state.checkpoint.preview === undefined
	) {
		return submission.wait(context);
	}
	const owner = messageId !== undefined && laneBotId === undefined && task.input.requestId.startsWith("tg:");
	const typing = new TypingPulse(port, chatId, runtime.signal, deps.log, Date.now, indicator.typingMs, threadId);
	const draft = deps.rich === true && task.state.checkpoint.preview === undefined;
	const preview = new PreviewStreamer({
		port,
		chatId,
		...(threadId === undefined ? {} : { threadId }),
		replyTo: messageId,
		log: deps.log,
		messageId: task.state.checkpoint.preview?.messageId,
		signal: runtime.signal,
		now: () => runtime.now(),
		intervalMs: deps.previewIntervalMs ?? indicator.editMs,
		refreshMs: indicator.draftRefreshMs,
		...(draft ? { draftId: Number(task.id) } : {}),
		...(background ? { draftOnly: true } : {}),
		onCreated: (id) =>
			runtime.commit((_tx, current) => running({ ...waitOf(current), preview: { messageId: id } }), context),
	});
	const tracker = new LiveTracker(submission.id);
	// An owner's `previewText: false` hook: the preview shows progress and tool hints, never unchecked answer text.
	const showText = !background && deps.hooks?.previewText() !== false;
	const label = background ? backgroundLabel(task.input.requestId, indicator) : undefined;
	const watch = await runtime.watchDoc(LiveDoc, runtime.conversationId, context);
	// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: ported as it runs on the live install; kept flat to stay comparable
	watch?.start(async (call) => {
		if (call.kind !== "value" || call.retired) return;
		const frame = tracker.update(call.value);
		const shown = frame.mine && leadsRun(frame.run, task.id, owner);
		typing.set(shown);
		// Another delivery leads this run: stop this preview, so its draft is not refreshed next to the leader's.
		if (frame.mine && !shown) void preview.close();
		if (shown)
			preview.push({
				...frame,
				text: showText ? frame.text : "",
				compacting: frame.compacting ? indicator.compacting : undefined,
				...(label === undefined ? {} : { label }),
			});
	});
	try {
		return await submission.wait(context);
	} finally {
		await watch?.stop();
		releaseRuns(task.id);
		typing.stop();
		await preview.close();
	}
}

function waitOf(current: Running): WaitState {
	const checkpoint = current.state.checkpoint;
	return checkpoint.phase === "wait" ? checkpoint : { phase: "wait" };
}

function running(checkpoint: DeliverState): Next {
	return { status: "running", checkpoint };
}

export function terminal(): Next {
	return { status: "terminal", outcome: { status: "completed", result: null } };
}

async function decide(tx: Tx, current: Running, settled: SettledSubmissionRecord, runtime: Runtime): Promise<Next> {
	const wait = waitOf(current);
	// This delivery decides now: its submission no longer claims a shared answer ahead of the others.
	forgetOwner(await tx.doc(Delivered, runtime.conversationId), Number(settled.id));
	if (settled.status === "unanswered" && settled.reason === "aborted") {
		// Steered into a run that /stop ended: submit it again (`runStop` records it), keeping the preview.
		const resume = await tx.doc(StopResume, runtime.conversationId);
		const at = resume.ids.indexOf(Number(settled.id));
		if (at >= 0) {
			resume.ids.splice(at, 1);
			const again: WaitState = { phase: "wait", resubmit: (wait.resubmit ?? 0) + 1 };
			if (wait.preview !== undefined) again.preview = wait.preview;
			return running(again);
		}
	}
	const outcome = await outcomeOf(tx, settled, runtime.conversationId, current.id, isOwner(current.input));
	const next: SendState = { phase: "send", outcome, sent: 0, messageIds: [] };
	if (wait.preview !== undefined) next.preview = wait.preview;
	return running(next);
}

async function outcomeOf(
	tx: Tx,
	settled: SettledSubmissionRecord,
	conversationId: ConversationId,
	taskId: number,
	owner: boolean,
): Promise<Outcome> {
	if (settled.status === "unanswered") {
		const detail = trimDetail(settled.detail);
		return detail === undefined
			? { kind: "unanswered", reason: settled.reason }
			: { kind: "unanswered", reason: settled.reason, detail };
	}
	if (settled.type !== "input") return { kind: "unanswered", reason: "not_an_input" };
	return claimAnswer(tx, conversationId, settled.answer, taskId, owner);
}

/**
 * Claim an answer entry for this task; an answer already claimed by another task is `shared`. Another input's delivery
 * also takes as `shared` an answer an owner's message of the same run settled with, while that message's delivery has
 * not decided yet (T2586): the owner's delivery claims it.
 */
async function claimAnswer(
	tx: Tx,
	conversationId: ConversationId,
	answer: EntryId,
	taskId: number,
	owner: boolean,
): Promise<Outcome> {
	const delivered = await tx.doc(Delivered, conversationId);
	const key = String(answer);
	const claim = Object.hasOwn(delivered.answers, key) ? delivered.answers[key] : undefined;
	if (claim !== undefined && claim.taskId !== taskId) return { kind: "shared", entryId: answer };
	if (claim === undefined && !owner && (await ownerShares(tx, delivered, answer)))
		return { kind: "shared", entryId: answer };
	if (claim === undefined) {
		delivered.answers[key] = { taskId, state: "sending" };
		delivered.order.push(answer);
		while (delivered.order.length > DELIVERED_RING_SIZE) delete delivered.answers[String(delivered.order.shift())];
	}
	return { kind: "answer", entryId: answer };
}
