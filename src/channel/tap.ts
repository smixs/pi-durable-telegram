import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Conversation, TaskId } from "@earendil-works/pi-durable";
import type { CallbackQuery } from "grammy/types";
import { contextLine, markChosen } from "../format/rich.ts";
import { telegramErrorSummary } from "../telegram/errors.ts";
import { APPROVAL_KEY, ApprovalDecision, parseApprovalData } from "./approval.ts";
import { routable, topicId } from "./classify.ts";
import { Buttons, buttonMessageKey, ChatInfo, rememberButtons, topic } from "./docs.ts";
import { admit } from "./intake.ts";
import type { ChannelRuntime } from "./scope.ts";

const CONTEXT_CHARS = 1500;

type Tap = { chatId: number; messageId: number; sent: string; data: string; laneBotId?: string };

export function callbackContent(data: string, sent: string): string {
	const context = contextLine(sent, CONTEXT_CHARS);
	return context === "" ? data : `${data}\n\n(button under your message: «${context}»)`;
}

/**
 * A tap on an answer's button is the user's next message: the button's data and a line naming the message it was
 * under. It is admitted once per callback query, so a redelivered tap is a duplicate; then the message shows the
 * choice. Buttons of any old message work; without the sent Markdown the choice is just not marked.
 */
export async function handleTap(rt: ChannelRuntime, query: CallbackQuery): Promise<void> {
	await rt.port.answerCallbackQuery(query.id).catch((error: unknown) => {
		rt.log.debug("callback_answer_failed", telegramErrorSummary(error));
	});
	const message = query.message;
	// InaccessibleMessage has no route: acknowledge, but never inject or approve in General.
	if (query.data === undefined || !routable(message)) return;
	const route = topic(topicId(message));
	const chatId = message.chat.id;
	const messageId = message.message_id;
	const approval = parseApprovalData(query.data);
	if (approval !== undefined) return approvalTap(rt, approval, chatId, messageId, route.threadId);
	const conversation = await rt.directory.get(chatId, BG, route.threadId);
	const sent = (await rt.harness.snapshot(Buttons, conversation.id, BG))?.messages[String(messageId)];
	const content = callbackContent(query.data, sent ?? message.text ?? "");
	const input = { chatId, ...route, messageId, requestId: `tg:${chatId}:cq:${query.id}`, content };
	const result = await admit(conversation, rt.deliver, input, BG);
	rt.log.info(result === "admitted" ? "tap_admitted" : "update_duplicate", { chat: chatId, message: messageId });
	if (result === "admitted" && sent !== undefined)
		rt.track(markChoice(rt, conversation, { chatId, messageId, sent, data: query.data }));
}

/**
 * A gate's button wakes the parked `ask_approval` call; the call itself marks the message, and nothing is admitted.
 * Only a gate of this chat counts: the call's conversation (the chat's own or a helper's) must belong to it.
 */
async function approvalTap(
	rt: ChannelRuntime,
	approval: { taskId: TaskId; allow: boolean },
	chatId: number,
	messageId: number,
	threadId?: number,
): Promise<void> {
	const task = await rt.harness.getTask(approval.taskId, BG);
	const owner = task === undefined ? undefined : await rt.harness.snapshot(ChatInfo, task.conversationId, BG);
	if (owner?.chatId !== chatId || owner.threadId !== threadId) {
		rt.log.warn("approval_tap_foreign", { chat: chatId, message: messageId });
		return;
	}
	const value = { allow: approval.allow };
	const result = await rt.harness.signal(approval.taskId, ApprovalDecision, APPROVAL_KEY, value, BG);
	rt.log.info("approval_tap", { chat: chatId, message: messageId, result });
}

/** Mark the tapped button and disable the other choices of its row; failures are logged, never thrown. */
export async function markChoice(
	rt: Pick<ChannelRuntime, "port" | "log">,
	conversation: Conversation,
	tap: Tap,
): Promise<void> {
	const marked = markChosen(tap.sent, tap.data);
	if (marked === undefined) return;
	try {
		await rt.port.editMessageText(tap.chatId, tap.messageId, marked, { rich: true });
		await conversation.commit(
			async (tx) =>
				rememberButtons(await tx.doc(Buttons, conversation.id), buttonMessageKey(tap, tap.messageId), marked),
			BG,
		);
	} catch (error) {
		rt.log.warn("tap_mark_failed", { chat: tap.chatId, ...telegramErrorSummary(error) });
	}
}
