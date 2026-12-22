import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
	AssistantEntry,
	type ConversationHandle,
	type ConversationId,
	defineTask,
	type NextTaskState,
	type RunningTask,
	type SettledSubmissionRecord,
	SubmissionSettled,
	type TaskRuntime,
	type Tx,
	UserEntry,
} from "@earendil-works/pi-durable";
import { ChatInfo } from "../channel/docs.ts";
import { admitIn } from "../channel/intake.ts";
import { finalReplyText } from "../delivery/final-text.ts";
import { DELIVER_TASK, type DeliverTask } from "../delivery/task.ts";
import { withdrawnStarts, withWithdrawn } from "../format/withdrawn.ts";
import { LaneHelperTask, LaneMap, LaneSubmissionScope } from "../lanes/docs.ts";
import { SkillReads } from "./helper-compaction.ts";

export const HELPER_TASK = "tg.helper";
/** The key the helper's child submission settles under (`SubmissionDraft.notify`). */
export const HELPER_SETTLED_KEY = "settled";
type Input = { task: string };
/**
 * Version 2: `start` admits the task to the child conversation and parks on `SubmissionSettled` in the same commit, so
 * the helper holds no invocation while its child works and survives restarts without a waiter; `settled` reads the
 * signal and reports. `legacy` is a version-1 task (phase `work`) migrated mid-flight: its submission was made without
 * `notify`, so it keeps waiting the old way.
 */
type State = { phase: "start" } | { phase: "settled" } | { phase: "legacy" };
type Runtime = TaskRuntime<Input, State, null, object>;
type Next = NextTaskState<State, null>;
type Report = { status: "done" | "error" | "interrupted"; text: string };
const DONE = { status: "terminal", outcome: { status: "completed", result: null } } as const;
const ABORTED = { status: "terminal", outcome: { status: "aborted" } } as const;

async function reportOf(tx: Tx, settled: SettledSubmissionRecord): Promise<Report> {
	if (settled.status === "unanswered") {
		const { reason } = settled;
		const interrupted = reason === "aborted" || reason === "interrupted" || reason === "restart_limit";
		return { status: interrupted ? "interrupted" : "error", text: `The helper gave no answer (${reason}).` };
	}
	if (settled.type !== "input") return { status: "error", text: "The helper did not answer its task." };
	const entry = await tx.entry(AssistantEntry, settled.answer);
	return { status: "done", text: finalReplyText(entry?.model?.[0]) ?? "(the helper answered with no text)" };
}

/** Admit the report through the reminder wake path, or directly to the staff lane (silent, no Telegram) when the staff lane owns it. */
async function wake(
	tx: Tx,
	runtime: Runtime,
	parent: ConversationHandle | undefined,
	allowed: ReadonlySet<number>,
	report: Report,
): Promise<void> {
	const conversationId = runtime.conversationId;
	const id = `h${runtime.taskId}`;
	const content = `[helper ${id} ${report.status}] ${report.text}`;
	const shId = (await tx.doc(LaneMap)).sh;
	if (shId !== undefined && shId === (conversationId as number)) {
		const meta = await tx.doc(LaneHelperTask, runtime.taskId);
		const subId = await parent?.admit(tx, {
			type: "input",
			content,
			requestId: `helper-report:${id}`,
			whenBusy: "followUp",
		});
		if (subId !== undefined && meta.scope !== undefined) {
			Object.assign(await tx.doc(LaneSubmissionScope, String(subId), null), {
				scope: meta.scope,
				kind: "helper-report" as const,
				helperTaskId: runtime.taskId as number,
			});
		}
		return;
	}
	const chat = await tx.doc(ChatInfo, conversationId);
	if (!allowed.has(chat.chatId)) return;
	const deliver = runtime.registry.task(DELIVER_TASK) as unknown as DeliverTask;
	await admitIn(tx, conversationId, deliver, {
		...chat,
		requestId: `helper-report:${id}`,
		content,
	});
}

async function finish(
	runtime: Runtime,
	allowed: ReadonlySet<number>,
	report: (tx: Tx) => Report | Promise<Report>,
	context: Context,
) {
	const parent = await runtime.conversation(runtime.conversationId, context);
	await runtime.commit(async (tx) => {
		const shId = (await tx.doc(LaneMap)).sh;
		if (shId !== undefined && shId === (runtime.conversationId as number)) {
			const meta = await tx.doc(LaneHelperTask, runtime.taskId);
			if (meta.suppressWake === true) return DONE;
		}
		await wake(tx, runtime, parent, allowed, await report(tx));
		return DONE;
	}, context);
}

/** The child conversation, or a reason to end now: it is missing, the chat left the allow-list, or helpers are off. */
async function child(
	task: RunningTask<Input, State, null>,
	runtime: Runtime,
	context: Context,
	allowed: ReadonlySet<number>,
): Promise<ConversationHandle | Report> {
	let childId: ConversationId | undefined;
	await runtime.commit(async (tx) => {
		childId = (await tx.scanConversations({ ownerTaskId: task.id }, 1)).items[0]?.id;
		return undefined;
	}, context);
	const handle = childId === undefined ? undefined : await runtime.conversation(childId, context);
	if (handle === undefined) throw new Error("The helper's conversation is missing.");
	const chat = await runtime.snapshot(ChatInfo, runtime.conversationId, context);
	const shId = (await runtime.snapshot(LaneMap, context))?.sh;
	const isStaff = shId !== undefined && shId === (runtime.conversationId as number);
	if ((!isStaff && !allowed.has(chat?.chatId ?? 0)) || runtime.registry.extension("helpers") === undefined) {
		const aborted = await handle.abort(context);
		return {
			status: "interrupted",
			text: withWithdrawn("The helper was disabled.", withdrawnStarts(aborted, handle.id)),
		};
	}
	return handle;
}

/** A failure that is not our abort becomes an error report; an abort is left to the abort handler. */
function failed(runtime: Runtime, error: unknown): Report {
	if (runtime.signal.aborted) throw error;
	runtime.report(error);
	return { status: "error", text: "The helper could not complete its task." };
}

async function start(
	task: RunningTask<Input, State, null>,
	runtime: Runtime,
	context: Context,
	allowed: ReadonlySet<number>,
): Promise<void> {
	let found: ConversationHandle | Report;
	try {
		found = await child(task, runtime, context, allowed);
	} catch (error) {
		const report = failed(runtime, error);
		return finish(runtime, allowed, () => report, context);
	}
	if (!("id" in found)) {
		const report = found;
		return finish(runtime, allowed, () => report, context);
	}
	const handle = found;
	// Admit and park in one commit: no window where the child could settle before the sleep is stored, and a rerun
	// finds the same submission by its request id.
	await runtime.commit(async (tx): Promise<Next> => {
		await handle.admit(tx, {
			type: "input",
			content: task.input.task,
			requestId: `helper:${task.id}`,
			notify: { taskId: task.id, key: HELPER_SETTLED_KEY },
		});
		return {
			status: "sleeping",
			checkpoint: { phase: "settled" },
			signals: [SubmissionSettled.key(HELPER_SETTLED_KEY)],
		};
	}, context);
}

/** The compaction-loop guard's stop text, when the guard stopped this helper's child conversation. */
async function guardStop(
	task: RunningTask<Input, State, null>,
	runtime: Runtime,
	context: Context,
): Promise<string | undefined> {
	let childId: ConversationId | undefined;
	await runtime.commit(async (tx) => {
		childId = (await tx.scanConversations({ ownerTaskId: task.id }, 1)).items[0]?.id;
		return undefined;
	}, context);
	if (childId === undefined) return undefined;
	return (await runtime.snapshot(SkillReads, childId, context))?.stopped;
}

async function settled(
	task: RunningTask<Input, State, null>,
	runtime: Runtime,
	context: Context,
	allowed: ReadonlySet<number>,
): Promise<void> {
	const state = await runtime.readSignal(SubmissionSettled, HELPER_SETTLED_KEY, context);
	if (state?.kind !== "value") {
		// Woken without the record (it expired or the wake was not the signal): nothing to report but that.
		return finish(runtime, allowed, () => ({ status: "error", text: "The helper's answer was lost." }), context);
	}
	// The plugin may have been turned off while the helper slept: say so, as a helper caught at start would.
	if (runtime.registry.extension("helpers") === undefined) {
		return finish(runtime, allowed, () => ({ status: "interrupted", text: "The helper was disabled." }), context);
	}
	const record = state.value as SettledSubmissionRecord;
	// The guard's stop settles the child unanswered; report its reason instead of a bare "no answer".
	const stopped =
		record.status === "unanswered" ? await guardStop(task, runtime, context).catch(() => undefined) : undefined;
	const guarded =
		stopped === undefined ? undefined : { status: "interrupted" as const, text: `The helper was stopped: ${stopped}` };
	await finish(runtime, allowed, (tx) => guarded ?? reportOf(tx, record), context);
}

/** A version-1 helper caught by the upgrade: its submission has no `notify`, so wait for it as version 1 did. */
async function legacy(
	task: RunningTask<Input, State, null>,
	runtime: Runtime,
	context: Context,
	allowed: ReadonlySet<number>,
): Promise<void> {
	let report: (tx: Tx) => Report | Promise<Report>;
	try {
		const found = await child(task, runtime, context, allowed);
		if (!("id" in found)) {
			report = () => found;
		} else {
			const request = { type: "input", content: task.input.task, requestId: `helper:${task.id}` } as const;
			const done = await (await found.submit(request, context)).wait(context);
			report = (tx) => reportOf(tx, done);
		}
	} catch (error) {
		const fallback = failed(runtime, error);
		report = () => fallback;
	}
	await finish(runtime, allowed, report, context);
}

/** Version-1 checkpoints (`{ phase: "work" }`) continue as `legacy`; anything else starts over at `start`. */
export function migrateHelper(
	input: JsonValue,
	checkpoint: JsonValue,
	fromVersion: number,
): { input: Input; checkpoint: State } {
	const phase = (checkpoint as { phase?: unknown } | null)?.phase;
	const legacyWork = fromVersion === 1 && phase === "work";
	return { input: input as Input, checkpoint: legacyWork ? { phase: "legacy" } : { phase: "start" } };
}

async function abortStaffHelper(
	tx: Tx,
	task: RunningTask<Input, State, null>,
	runtime: Runtime,
	parent: ConversationHandle | undefined,
): Promise<NextTaskState<State, null> | undefined> {
	const shId = (await tx.doc(LaneMap)).sh;
	if (shId === undefined || shId !== (runtime.conversationId as number)) return undefined;
	const meta = await tx.doc(LaneHelperTask, task.id);
	if (meta.suppressWake !== true) return undefined;
	const reason = meta.abortDetail ?? meta.abortReason;
	if (meta.abortReason === "sh_workdir_changed" && reason !== undefined) {
		await parent?.admit(tx, {
			type: "write",
			requestId: `helper-workdir-abort:h${task.id}`,
			entry: {
				kind: UserEntry.kind,
				model: [{ role: "user", content: `[helper h${task.id} interrupted] ${reason}`, timestamp: runtime.now() }],
			},
		});
	}
	return reason === undefined ? ABORTED : { status: "terminal", outcome: { status: "aborted", reason } };
}

/** Core registration lets existing helpers settle even when the plugin is disabled between runs. */
export function createHelperTask(allowed: ReadonlySet<number>) {
	return defineTask<Input, State, null>({
		name: HELPER_TASK,
		version: 2,
		initial: () => ({ phase: "start" }),
		phases: {
			start: (task, runtime, context) => start(task, runtime, context, allowed),
			settled: (task, runtime, context) => settled(task, runtime, context, allowed),
			legacy: (task, runtime, context) => legacy(task, runtime, context, allowed),
		},
		migrate: migrateHelper,
		abort: async (task, runtime, context) => {
			const parent = await runtime.conversation(runtime.conversationId, context);
			await runtime.commit(async (tx): Promise<NextTaskState<State, null>> => {
				const staffOutcome = await abortStaffHelper(tx, task, runtime, parent);
				if (staffOutcome !== undefined) return staffOutcome;
				await wake(tx, runtime, parent, allowed, { status: "interrupted", text: "The helper was stopped." });
				return ABORTED;
			}, context);
		},
	});
}

export type HelperTask = ReturnType<typeof createHelperTask>;
