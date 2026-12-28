import { defineDoc } from "@earendil-works/pi-durable";

/** A topic is an address within an allowed private chat, not another principal. */
export type ChatAddress = { chatId: number; threadId?: number };

/** Only positive topic ids change the legacy key or appear on the wire. */
export function topic(threadId?: number): { threadId?: number } {
	return threadId !== undefined && threadId > 0 ? { threadId } : {};
}

export function chatKey(chatId: number, threadId?: number): string {
	return threadId !== undefined && threadId > 0 ? `${chatId}:${threadId}` : String(chatId);
}

/** Telegram chat/topic key → durable conversation id. */
export const ChatMap = defineDoc<{ chats: Record<string, number> }>({
	kind: "tg.chats",
	version: 1,
	checkpointWhen: () => false,
	scope: "session",
	initial: () => ({ chats: {} }),
});

/** The Telegram chat a conversation belongs to, so tools and tasks find it from `conversationId`. */
export const ChatInfo = defineDoc<ChatAddress>({
	kind: "tg.chat",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ chatId: 0 }),
});

/**
 * Ring of recently admitted Telegram message keys (`tg:<chat>:<message>:<date>`) and update markers (`u:<update>`):
 * redelivered updates are dropped. Keys of earlier versions (`tg:<chat>:<message>`) stay until they age out; no new
 * key matches them.
 */
export const Intake = defineDoc<{ keys: string[] }>({
	kind: "tg.intake",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ keys: [] }),
});

export const INTAKE_RING_SIZE = 2000;

export type DeliveryState = "sending" | "sent" | "unknown";

/** Which answer entries were claimed for delivery, by which task: an answer is sent to Telegram once. */
export const Delivered = defineDoc<{
	answers: Record<string, { taskId: number; state: DeliveryState }>;
	order: number[];
	/**
	 * Owner submissions admitted while a run was busy, until their delivery decides (T2586). An answer one of them
	 * settled with is the owner's: another input's delivery of the same run takes it as `shared`. Absent in older docs.
	 */
	owners?: number[];
}>({
	kind: "tg.delivered",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ answers: {}, order: [] }),
});

export const DELIVERED_RING_SIZE = 500;

/** The exact Markdown of recently sent messages with callback buttons, by message id: a tap marks its choice there. */
export const Buttons = defineDoc<{ messages: Record<string, string>; order: (string | number)[] }>({
	kind: "tg.buttons",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ messages: {}, order: [] }),
});

export const BUTTONS_RING_SIZE = 50;

/** Several allowed private chats can share the staff-lane conversation. Their button ids must stay separate. */
export function buttonMessageKey(input: { laneBotId?: string; chatId: number }, messageId: number): number | string {
	return input.laneBotId === undefined ? messageId : `${input.laneBotId}:${input.chatId}:${messageId}`;
}

/** Keep `markdown` as the text of `messageId`, dropping the oldest messages beyond `BUTTONS_RING_SIZE`. */
export function rememberButtons(
	doc: { messages: Record<string, string>; order: (string | number)[] },
	messageId: number | string,
	markdown: string,
): void {
	if (!Object.hasOwn(doc.messages, String(messageId))) doc.order.push(messageId);
	doc.messages[String(messageId)] = markdown;
	while (doc.order.length > BUTTONS_RING_SIZE) delete doc.messages[String(doc.order.shift())];
}

/** Message ids sent by plugin commands: only buttons under these messages run a command instead of reaching the model. */
export const CommandMessages = defineDoc<{ messages: Record<string, boolean>; order: (string | number)[] }>({
	kind: "tg.command-messages",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ messages: {}, order: [] }),
});

export const COMMAND_MESSAGES_RING_SIZE = 100;

/** Keep `messageId` as command-owned, dropping the oldest beyond `COMMAND_MESSAGES_RING_SIZE`. */
export function rememberCommandMessage(
	doc: { messages: Record<string, boolean>; order: (string | number)[] },
	messageId: number | string,
): void {
	if (!Object.hasOwn(doc.messages, String(messageId))) doc.order.push(messageId);
	doc.messages[String(messageId)] = true;
	while (doc.order.length > COMMAND_MESSAGES_RING_SIZE) delete doc.messages[String(doc.order.shift())];
}

/**
 * `tg:<chatId>:<messageId>:<date>`: the intake key and the durable request id of the message's submission. Message ids
 * start again when the bot (its token) changes; the send date keeps a new message apart from an old one with the same
 * id, and a redelivered update carries the same date.
 */
export function messageKey(chatId: number, messageId: number, date: number): string {
	return `tg:${chatId}:${messageId}:${date}`;
}

/** `u:<updateId>`: kept next to a key, so a duplicate can be told apart as a redelivery of the same update. */
export function updateMarker(updateId: number): string {
	return `u:${updateId}`;
}

/** Add `key` to a ring, dropping the oldest beyond `size`; false when it was already present. */
export function pushRing(keys: string[], key: string, size: number): boolean {
	if (keys.includes(key)) return false;
	keys.push(key);
	if (keys.length > size) keys.splice(0, keys.length - size);
	return true;
}

/**
 * Submissions a /stop caught after they were steered into the run it stopped: the user did not ask to stop them, so
 * their delivery submits them again instead of ending silently. A ring; each id leaves when its delivery takes it.
 */
export const StopResume = defineDoc<{ ids: number[] }>({
	kind: "tg.stop-resume",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ ids: [] }),
});

export const STOP_RESUME_RING_SIZE = 200;
