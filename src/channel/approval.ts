import { type ConversationId, defineDoc, defineSignal, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";

/**
 * The owner's answer to an `ask_approval` gate, delivered to the parked tool call's task: a tap on one of its two
 * buttons (`allow`), or a message typed while it waited (`allow: false` with the `text`, which the model reads).
 */
export const ApprovalDecision = defineSignal({
	name: "tg.approval",
	version: 1,
	schema: obj({ allow: bool(), text: opt(str()) }),
});

/** The one signal key of a gate: every tool call is its own task. */
export const APPROVAL_KEY = "decision";

export type PendingApproval = { messageId?: number; markdown?: string; until: number };

/** Gates waiting in a conversation, by the tool call's task id; the typed-answer path and the tap path read it. */
export const ApprovalPending = defineDoc<{ items: Record<string, PendingApproval> }>({
	kind: "tg.approval-pending",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ items: {} }),
});

const DATA = /^tg-approval:(\d+):(yes|no)$/;

/** Callback data of a gate's button: well under Telegram's 64 bytes, and never admitted as a message. */
export function approvalData(taskId: TaskId, allow: boolean): string {
	return `tg-approval:${taskId}:${allow ? "yes" : "no"}`;
}

export function parseApprovalData(data: string): { taskId: TaskId; allow: boolean } | undefined {
	const match = DATA.exec(data);
	if (match === null) return undefined;
	return { taskId: Number(match[1]) as TaskId, allow: match[2] === "yes" };
}

/** The text of a user input, for a typed answer to a gate. */
export function inputText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((part) => (part?.type === "text" && typeof part.text === "string" ? [part.text] : []))
		.join("\n");
}

/**
 * In the commit that admits a typed message: every gate waiting in the conversation wakes with that text, so the
 * answer is not stuck behind the gate. The message itself is still admitted and answered after it.
 */
export async function answerPendingWithText(tx: Tx, conversationId: ConversationId, content: unknown): Promise<void> {
	const pending = await tx.doc(ApprovalPending, conversationId);
	const ids = Object.keys(pending.items);
	if (ids.length === 0) return;
	const text = inputText(content).trim() || "[a message without text]";
	for (const id of ids) {
		await tx.signal(Number(id) as TaskId, ApprovalDecision, APPROVAL_KEY, { allow: false, text });
	}
}
