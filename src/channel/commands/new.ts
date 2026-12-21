import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { withdrawnStarts, withWithdrawn } from "../../format/withdrawn.ts";
import { recordKey } from "../intake.ts";
import { type MessageScope, reply } from "../scope.ts";

export const NEW_REPLY = "New context. Old history is kept.";

/** /new keeps the stored transcript but starts a fresh context. Only the abort commit knows what it withdrew. */
export async function runNew(scope: MessageScope): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
	const id = scope.conversation.id;
	const running = (await scope.rt.harness.snapshot(LiveDoc, id, BG))?.run !== undefined;
	const aborted = await scope.conversation.abort(BG);
	await scope.conversation.reset(undefined, BG);
	await reply(scope, newReply({ running, queued: withdrawnStarts(aborted, id) }));
}

export function newReply(dropped: { running: boolean; queued: readonly string[] }): string {
	const text = dropped.running ? `${NEW_REPLY}\nThe request in progress was stopped.` : NEW_REPLY;
	return withWithdrawn(text, dropped.queued);
}
