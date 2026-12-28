import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { splitPlain } from "../format/chunk.ts";
import { splitRich, stripButtons } from "../format/rich.ts";
import { isFatalHarnessError } from "../runtime/fatal.ts";
import { errorSummary } from "../runtime/log.ts";
import { telegramErrorSummary } from "../telegram/errors.ts";
import { buttonMessageKey, CommandMessages, rememberCommandMessage, topic } from "./docs.ts";
import type { ChannelCommand, ChannelCommandContext } from "./hooks.ts";
import { recordKey } from "./intake.ts";
import type { ChannelRuntime, CommandScope } from "./scope.ts";

/** Parse callback data that addresses a plugin command: `/<command> <args>`. */
export function commandData(data: string): { name: string; args: string } | undefined {
	const match = /^\/([a-z0-9_]{1,32})(?:\s+([\s\S]*))?$/.exec(data);
	if (match === null) return undefined;
	return { name: match[1] as string, args: match[2] ?? "" };
}

/** Run a plugin command outside the update handler; redelivery and exceptions are handled here. */
export function detachPluginCommand(scope: CommandScope, command: ChannelCommand, args: string): void {
	scope.rt.track(
		runPluginCommand(scope, command, args).catch((error: unknown) => {
			if (isFatalHarnessError(error)) scope.rt.onFatal(`storage failure in /${command.command}`, error);
			else scope.rt.log.error("command_failed", { command: command.command, error: errorSummary(error) });
		}),
	);
}

/** Record the update once, then run the command with the small command context. */
export async function runPluginCommand(scope: CommandScope, command: ChannelCommand, args: string): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
	const ctx: ChannelCommandContext = {
		conversation: scope.conversation,
		chatId: scope.chatId,
		...topic(scope.threadId),
		args,
		configuredModel: scope.rt.configuredModel,
		startupModel: { model: scope.rt.model, thinkingLevel: scope.rt.thinkingLevel },
		reply: (markdown) => replyFromCommand(scope, markdown),
	};
	await command.run(ctx);
}

/** Send a command answer, split to Telegram's limits; a part that fails ends the answer. */
async function replyFromCommand(scope: CommandScope, markdown: string): Promise<void> {
	const parts = scope.rt.rich ? splitRich(markdown) : splitPlain(stripButtons(markdown));
	try {
		for (const [index, part] of parts.entries()) await whileRecording(scope, sendPart(scope, part, index === 0));
	} catch (error) {
		scope.rt.log.warn("command_reply_failed", { chat: scope.chatId, ...telegramErrorSummary(error) });
	}
}

/**
 * A tap can arrive before the message under it is allow-listed: Telegram shows the message first, the send answer and
 * the commit follow. The pending send is kept so that such a tap waits for it.
 */
async function whileRecording(scope: CommandScope, work: Promise<void>): Promise<void> {
	scope.rt.recording.set(work, scope.conversation.id);
	try {
		await work;
	} finally {
		scope.rt.recording.delete(work);
	}
}

/** Resolves once the conversation's command messages that were being sent are recorded, or have failed. */
export async function commandMessagesRecorded(rt: ChannelRuntime, conversationId: ConversationId): Promise<void> {
	const pending = [...rt.recording].filter(([, id]) => id === conversationId).map(([work]) => work);
	await Promise.allSettled(pending);
}

/** Send one message of a command answer and allow-list it for command button taps. */
async function sendPart(scope: CommandScope, text: string, first: boolean): Promise<void> {
	const messageId = await scope.rt.port.sendMessage(scope.chatId, text, {
		...topic(scope.threadId),
		...(!first || scope.messageId === undefined ? {} : { replyTo: scope.messageId }),
		...(scope.rt.rich ? { rich: true } : {}),
	});
	const key = buttonMessageKey(scope, messageId);
	await scope.conversation.commit(async (tx) => {
		rememberCommandMessage(await tx.doc(CommandMessages, scope.conversation.id), key);
	}, BG);
}
