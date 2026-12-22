import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { InboxDoc, LiveDoc, UserEntry } from "@earendil-works/pi-durable";
import { type StillStoppingInfo, stopStaffRun } from "../../lanes/stop.ts";
import { text as uiText } from "../../runtime/texts.ts";
import { STOP_RESUME_RING_SIZE, StopResume } from "../docs.ts";
import { recordKey } from "../intake.ts";
import { type CommandScope, reply } from "../scope.ts";

function formatStillStopping(pending: StillStoppingInfo): string {
	const names = pending.helperIds.map((id) => `h${id}`).join(", ");
	const helperPart =
		pending.helperIds.length === 0
			? undefined
			: pending.helperIds.length === 1
				? uiText("stopHelperOne", { names })
				: uiText("stopHelperMany", { names });
	if (pending.runPending && helperPart !== undefined) {
		return uiText("stopStillRunAndHelpers", { helpers: helperPart });
	}
	if (pending.runPending) {
		return uiText("stopStillRun");
	}
	if (helperPart !== undefined) {
		return uiText(pending.helperIds.length === 1 ? "stopStillHelper" : "stopStillHelpers", { helpers: helperPart });
	}
	return uiText("stopStopping");
}

/** Stop the staff lane's active run and its helpers (`/stop sh`), keeping the owner's own run untouched and the lane silent. */
async function stopStaffLane(scope: CommandScope): Promise<void> {
	const result = await stopStaffRun(
		scope.rt.harness,
		{
			now: Date.now,
			stopRequestId: scope.key,
			waitTimeoutMs: scope.rt.staffStopTimeoutMs,
			onStillStopping: (pending) => reply(scope, formatStillStopping(pending)),
		},
		BG,
	);
	if (!result.active) {
		await reply(scope, uiText("stopNotActive"));
		return;
	}
	if (!result.stopped) {
		await reply(scope, uiText("stopNothing"));
		return;
	}
	await reply(scope, result.queued > 0 ? uiText("stopDoneQueued", { queued: result.queued }) : uiText("stopDone"));
}

/**
 * /stop and a draft's stop button: abort the task that owns the current run (and with it its tool tasks), not the
 * conversation, so queued messages stay; then a passive write gives the conversation a boundary to place them.
 * Messages steered into the stopped run after it started (`run.inputs` past the first) are recorded in `StopResume`
 * before the abort: their deliveries submit them again, so they are answered after the stop instead of dropped.
 * `/stop sh` targets the quiet staff lane instead of the user's own conversation.
 */
export async function runStop(scope: CommandScope, args = "", expectedSubmissionId?: number): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
	if (args.trim().toLowerCase() === "sh") return stopStaffLane(scope);
	return stopRun(scope, expectedSubmissionId);
}

async function stopRun(scope: CommandScope, expectedSubmissionId?: number): Promise<void> {
	const { harness } = scope.rt;
	const id = scope.conversation.id;
	const live = async () => (await harness.snapshot(LiveDoc, id, BG))?.run;
	const stopping = await live();
	// The draft's run may have finished between routing and this detached command.
	if (expectedSubmissionId !== undefined && !stopping?.inputs.some((input) => input === expectedSubmissionId)) return;
	if (stopping === undefined) {
		await reply(scope, "Nothing is running.");
		return;
	}
	let resumed = 0;
	let current: typeof stopping | undefined = stopping;
	while (current !== undefined && current.inputs[0] === stopping.inputs[0]) {
		const steered = current.inputs.slice(1).map(Number);
		if (steered.length > 0) {
			resumed += await scope.conversation.commit(async (tx) => {
				const doc = await tx.doc(StopResume, id);
				const fresh = steered.filter((each) => !doc.ids.includes(each));
				doc.ids.push(...fresh);
				if (doc.ids.length > STOP_RESUME_RING_SIZE) doc.ids.splice(0, doc.ids.length - STOP_RESUME_RING_SIZE);
				return fresh.length;
			}, BG);
		}
		await harness.abortTask(current.taskId, BG);
		await harness.waitForTask(current.taskId, BG);
		current = await live();
	}
	const queued = ((await harness.snapshot(InboxDoc, id, BG))?.items.length ?? 0) + resumed;
	const message = { role: "user" as const, content: "[/stop]", timestamp: Date.now() };
	await scope.conversation.submit(
		{ type: "write", requestId: scope.key, entry: { kind: UserEntry.kind, model: [message] } },
		BG,
	);
	await reply(scope, queued > 0 ? `Stopped. ${queued} queued message(s) will continue.` : "Stopped.");
}
