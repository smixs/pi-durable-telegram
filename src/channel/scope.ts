import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { Conversation, ConversationId, Harness, ModelRef } from "@earendil-works/pi-durable";
import type { Message } from "grammy/types";
import type { CompactReportTask } from "../delivery/compact-report.ts";
import type { DeliverTask } from "../delivery/task.ts";
import type { Stt } from "../media/stt.ts";
import type { PluginReport } from "../plugins/load.ts";
import type { FatalHandler } from "../runtime/fatal.ts";
import type { Logger } from "../runtime/log.ts";
import { telegramErrorSummary } from "../telegram/errors.ts";
import type { TelegramPort } from "../telegram/port.ts";
import type { ConversationDirectory } from "./conversations.ts";
import { type ChatAddress, topic } from "./docs.ts";
import type { ChannelHookSet, ChatModelChoice } from "./hooks.ts";

/** Everything the update handlers and commands use once the channel has started. */
export type ChannelRuntime = {
	readonly harness: Harness;
	readonly directory: ConversationDirectory;
	readonly port: TelegramPort;
	readonly log: Logger;
	readonly allowed: ReadonlySet<number>;
	readonly workdir: string;
	readonly stt: Stt | undefined;
	/** The owner's channel hooks (`ctx.channel()` in plugins). */
	readonly hooks: ChannelHookSet;
	readonly models: Models | undefined;
	readonly model: ModelRef;
	readonly thinkingLevel: ModelThinkingLevel;
	/** The model the settings name; `model` differs when startup had to take a fallback. */
	readonly configuredModel: ChatModelChoice;
	/** Rich answers and command replies may carry buttons. */
	readonly rich: boolean;
	readonly downloadLimit: number;
	readonly deliver: DeliverTask;
	readonly compactReport: CompactReportTask;
	readonly startedAt: number;
	readonly version: string;
	/** Keep a detached operation alive until shutdown drains it. */
	readonly track: (work: Promise<unknown>) => void;
	/** Command messages being sent and not yet allow-listed, each with its conversation. */
	readonly recording: Map<Promise<unknown>, ConversationId>;
	readonly onFatal: FatalHandler;
	readonly now: () => Date;
	readonly plugins: PluginReport;
	/** Milliseconds `/stop sh` waits for helpers before sending an intermediate progress notice. */
	readonly staffStopTimeoutMs: number;
};

/** One incoming message being handled. */
export type MessageScope = {
	readonly rt: ChannelRuntime;
	readonly conversation: Conversation;
	readonly message: Message;
	readonly chatId: number;
	readonly threadId?: number;
	readonly messageId: number;
	/** The Telegram update that carried the message. */
	readonly updateId: number;
	/** `tg:<chat>:<message>:<date>`. */
	readonly key: string;
};

/** What a command needs; `messageId` is absent for a draft's stop button. */
export type CommandScope = Pick<MessageScope, "rt" | "conversation" | "chatId" | "threadId" | "key"> & {
	readonly messageId?: number;
	readonly updateId?: number;
};

/** A direct reply to the message (or a plain message), sent at most once; failures are logged, never thrown. */
export async function reply(
	scope: ChatAddress & { rt: Pick<ChannelRuntime, "port" | "log">; messageId?: number },
	text: string,
): Promise<void> {
	try {
		await scope.rt.port.sendMessage(scope.chatId, text, {
			...topic(scope.threadId),
			...(scope.messageId === undefined ? {} : { replyTo: scope.messageId }),
		});
	} catch (error) {
		scope.rt.log.warn("reply_failed", { chat: scope.chatId, ...telegramErrorSummary(error) });
	}
}
