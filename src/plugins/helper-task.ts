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
} from "@earendil-works/pi-durable";
import { ChatInfo } from "../channel/docs.ts";
import { admitIn } from "../channel/intake.ts";
import { finalReplyText } from "../delivery/final-text.ts";
import { DELIVER_TASK, type DeliverTask } from "../delivery/task.ts";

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

/** Admit the report through the reminder wake path, in the same commit that ends the helper. */
async function wake(tx: Tx, runtime: Runtime, allowed: ReadonlySet<number>, report: Report): Promise<void> {
	const conversationId = runtime.conversationId;
	const { chatId } = await tx.doc(ChatInfo, conversationId);
	if (!allowed.has(chatId)) return;
	const id = `h${runtime.taskId}`;
	const deliver = runtime.registry.task(DELIVER_TASK) as unknown as DeliverTask;
	await admitIn(tx, conversationId, deliver, {
		chatId,
		requestId: `helper-report:${id}`,
		content: `[helper ${id} ${report.status}] ${report.text}`,
	});
}

async function finish(
	runtime: Runtime,
	allowed: ReadonlySet<number>,
	report: (tx: Tx) => Report | Promise<Report>,
	context: Context,
) {
	await runtime.commit(async (tx) => {
		await wake(tx, runtime, allowed, await report(tx));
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
	if (!allowed.has(chat?.chatId ?? 0) || runtime.registry.extension("helpers") === undefined) {
		await handle.abort(context);
		return { status: "interrupted", text: "The helper was disabled." };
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

async function settled(runtime: Runtime, context: Context, allowed: ReadonlySet<number>): Promise<void> {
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
	await finish(runtime, allowed, (tx) => reportOf(tx, record), context);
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

/** Core registration lets existing helpers settle even when the plugin is disabled between runs. */
export function createHelperTask(allowed: ReadonlySet<number>) {
	return defineTask<Input, State, null>({
		name: HELPER_TASK,
		version: 2,
		initial: () => ({ phase: "start" }),
		phases: {
			start: (task, runtime, context) => start(task, runtime, context, allowed),
			settled: (_task, runtime, context) => settled(runtime, context, allowed),
			legacy: (task, runtime, context) => legacy(task, runtime, context, allowed),
		},
		migrate: migrateHelper,
		abort: (_task, runtime, context) =>
			runtime.commit(async (tx): Promise<NextTaskState<State, null>> => {
				await wake(tx, runtime, allowed, { status: "interrupted", text: "The helper was stopped." });
				return ABORTED;
			}, context),
	});
}

export type HelperTask = ReturnType<typeof createHelperTask>;
