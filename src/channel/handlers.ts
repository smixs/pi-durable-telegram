import { open } from "node:fs/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import type { Message, Update } from "grammy/types";
import { probeImage } from "../agent/tools/image-probe.ts";
import { truncate } from "../format/escape.ts";
import { contextLine } from "../format/rich.ts";
import {
	type Attachment,
	attachmentNote,
	attachmentOf,
	inboxPath,
	missingAttachmentNote,
	otherNote,
} from "../media/attachments.ts";
import { type Stt, SttError, sttFailureText, type Transcript } from "../media/stt.ts";
import { isFatalHarnessError } from "../runtime/fatal.ts";
import { errorSummary } from "../runtime/log.ts";
import { DownloadError, downloadToFile, downloadToMemory } from "../telegram/download.ts";
import { checkAccess } from "./access.ts";
import { classifyMessage, isTopicServiceOnly, routable, topicId } from "./classify.ts";
import { runCompact } from "./commands/compact.ts";
import { runNew } from "./commands/new.ts";
import { runHelp } from "./commands/start-help.ts";
import { runStatus } from "./commands/status.ts";
import { runStop } from "./commands/stop.ts";
import { Buttons, buttonMessageKey, messageKey, topic } from "./docs.ts";
import { draftScope } from "./draft-stop.ts";
import { admit, type DuplicateReason, knownAs } from "./intake.ts";
import { detachPluginCommand } from "./plugin-commands.ts";
import { forwardMarker } from "./provenance.ts";
import { type ChannelRuntime, type MessageScope, reply } from "./scope.ts";
import { handleTap } from "./tap.ts";

const MB = 1024 * 1024;

export type MessageInput = {
	readonly rt: Pick<ChannelRuntime, "harness" | "port" | "log" | "workdir" | "stt" | "downloadLimit" | "now" | "hooks">;
	readonly conversation: Conversation;
	readonly message: Message;
	readonly chatId: number;
	readonly threadId?: number;
	readonly messageId: number;
	readonly laneBotId?: string;
	readonly admit: (content: string) => Promise<boolean>;
};

/**
 * Handle one update: access gate, then a button tap, or a duplicate check and a command, text, attachment or voice
 * path that ends by admitting a delivery task. A draft's stop button runs /stop. Whatever an allowed user sends reaches the model: a file is saved and named, anything
 * else is described; the model decides what to do with it. Never awaits a model run; long commands run detached.
 * Never throws.
 */
export async function handleUpdate(rt: ChannelRuntime, update: Update): Promise<void> {
	try {
		await route(rt, update);
	} catch (error) {
		if (isFatalHarnessError(error)) rt.onFatal("storage failure while handling an update", error);
		else rt.log.error("update_failed", { update_id: update.update_id, error: errorSummary(error) });
	}
}

async function route(rt: ChannelRuntime, update: Update): Promise<void> {
	const access = checkAccess(update, rt.allowed);
	if (!access.allowed) {
		rt.log.info("update_ignored", access.fields);
		return;
	}
	if (update.callback_query !== undefined) return handleTap(rt, update.callback_query, update.update_id);
	const stopped = update.stopped_message_generation;
	if (stopped !== undefined) return stopFromDraft(rt, access.chatId, stopped, update.update_id);
	const message = update.message;
	if (!routable(message) || isTopicServiceOnly(message)) return;
	const scope = await scopeFor(rt, message, update.update_id);
	const reason = await knownAs(rt.harness, scope.conversation, scope.key, update.update_id, BG);
	if (reason !== undefined) return logDuplicate(scope, reason);
	const input: MessageInput = { ...scope, admit: (content) => admitContent(scope, content) };
	const classified = classifyMessage(message);
	if (classified.kind === "command" && forwardMarker(message) === undefined)
		return runCommand(scope, input, classified.name, classified.args);
	await dispatchMessage(input, classified);
}

async function scopeFor(rt: ChannelRuntime, message: Message, updateId: number): Promise<MessageScope> {
	const chatId = message.chat.id;
	const route = topic(topicId(message));
	const conversation = await rt.directory.get(chatId, BG, route.threadId);
	return {
		...route,
		rt,
		conversation,
		message,
		chatId,
		messageId: message.message_id,
		updateId,
		key: messageKey(chatId, message.message_id, message.date),
	};
}

/** A redelivery is routine; a known key under another update means a message was dropped that may be new. */
function logDuplicate(scope: MessageScope, reason: DuplicateReason | "admitted_concurrently"): void {
	const fields = { update_id: scope.updateId, chat: scope.chatId, message: scope.messageId, reason };
	if (reason === "other_update") scope.rt.log.warn("update_duplicate", fields);
	else scope.rt.log.info("update_duplicate", fields);
}

/** The shared text, attachment and voice path. Lane messages and forwarded commands enter as user text. */
export async function dispatchMessage(scope: MessageInput, classified = classifyMessage(scope.message)): Promise<void> {
	switch (classified.kind) {
		case "command":
			await submitContent(scope, scope.message.text ?? "");
			return;
		case "text":
			await submitContent(scope, classified.text);
			return;
		case "file":
			return handleAttachment(scope);
		case "voice":
			return handleVoice(scope);
		default:
			await submitContent(scope, otherNote(scope.message));
			return;
	}
}

async function runCommand(scope: MessageScope, input: MessageInput, name: string, args: string): Promise<void> {
	switch (name) {
		case "start":
		case "help":
			return runHelp(scope);
		case "status":
			return runStatus(scope);
		case "new":
			return detach(scope, "new", () => runNew(scope));
		case "stop":
			return detach(scope, "stop", () => runStop(scope, args));
		case "compact":
			return detach(scope, "compact", () => runCompact(scope, args));
		default: {
			const command = scope.rt.hooks.command(name);
			if (command !== undefined) return detachPluginCommand(scope, command, args);
			// Unknown commands go to the model as text: skills and prompts often use their own slash words.
			await submitContent(input, scope.message.text ?? `/${name}`);
			return;
		}
	}
}

/** A stop names the draft, not the topic. Never guess the current conversation. */
async function stopFromDraft(
	rt: ChannelRuntime,
	chatId: number,
	stopped: NonNullable<Update["stopped_message_generation"]>,
	updateId: number,
): Promise<void> {
	const liveRun = await draftScope(rt, chatId, stopped.draft_id, updateId, stopped.message_thread_id);
	if (liveRun === undefined) {
		rt.log.info("draft_stop_idle_ignored", { chat: chatId, updateId });
		return;
	}
	detach(liveRun.scope, "stop", () => runStop(liveRun.scope, "", liveRun.submissionId));
}

/** Commands that wait on durable work run outside the update handler, so polling (and a later /stop) continues. */
function detach(scope: Pick<MessageScope, "rt">, name: string, work: () => Promise<void>): void {
	scope.rt.track(
		work().catch((error: unknown) => {
			if (isFatalHarnessError(error)) scope.rt.onFatal(`storage failure in /${name}`, error);
			else scope.rt.log.error("command_failed", { command: name, error: errorSummary(error) });
		}),
	);
}

async function submitContent(scope: MessageInput, text: string): Promise<boolean> {
	const marker = forwardMarker(scope.message);
	const content = (marker === undefined ? text : `${marker}\n${text}`) + (await replyContext(scope));
	return scope.admit(content);
}

/** Admit the message for a model run; true when this call admitted it (false: a duplicate). */
async function admitContent(scope: MessageScope, content: string): Promise<boolean> {
	const input = {
		chatId: scope.chatId,
		...topic(scope.threadId),
		messageId: scope.messageId,
		requestId: scope.key,
		content,
	};
	const result = await admit(scope.conversation, scope.rt.deliver, input, BG, scope.updateId);
	if (result === "admitted") scope.rt.log.info("message_admitted", { chat: scope.chatId, message: scope.messageId });
	else logDuplicate(scope, "admitted_concurrently");
	return result === "admitted";
}

/** A reply carries the selected quote, or the original message using the same snapshot and limit as a tap. */
async function replyContext(scope: MessageInput): Promise<string> {
	const original = scope.message.reply_to_message;
	if (original === undefined) return "";
	const quote = scope.message.quote;
	if (quote !== undefined) return `\n\n(reply quoting: «${contextLine(quote.text, 1500)}»)`;
	const sent = original.from?.is_bot
		? (await scope.rt.harness.snapshot(Buttons, scope.conversation.id, BG))?.messages[
				String(buttonMessageKey(scope, original.message_id))
			]
		: undefined;
	const context = contextLine(sent ?? original.text ?? original.caption ?? "", 1500);
	if (context === "") return "";
	const name = contextLine(
		original.from === undefined ? "unknown" : `${original.from.first_name} ${original.from.last_name ?? ""}`,
		64,
	);
	const source = original.from?.is_bot ? "your message" : `message from ${name}`;
	return `\n\n(reply to ${source}: «${context}»)`;
}

/** Save the file and tell the model where it is; a file that cannot be fetched is still reported to the model. */
async function handleAttachment(scope: MessageInput, note?: string): Promise<void> {
	const attachment = attachmentOf(scope.message);
	if (attachment === undefined) {
		await submitContent(scope, otherNote(scope.message));
		return;
	}
	const caption = scope.message.caption;
	const limit = scope.rt.downloadLimit;
	if ((attachment.fileSize ?? 0) > limit) {
		const reason = `bots can download files up to ${Math.round(limit / MB)} MB`;
		await submitContent(scope, missingAttachmentNote({ attachment, reason, caption }));
		return;
	}
	const path = inboxPath(
		scope.rt.workdir,
		scope.rt.now(),
		scope.messageId,
		attachment.name,
		scope.threadId === undefined ? undefined : scope.conversation.id,
	);
	const failure = await saveAttachment(scope, attachment, path);
	if (failure !== undefined) {
		await submitContent(scope, missingAttachmentNote({ attachment, reason: failure, caption }));
		return;
	}
	const isImage = attachment.kind === "photo" || (await sniffImage(path));
	const kind = attachment.kind;
	await submitContent(
		scope,
		attachmentNote({
			kind,
			workdir: scope.rt.workdir,
			path,
			isImage,
			caption,
			...(note === undefined ? {} : { note }),
		}),
	);
}

/** Download into the inbox; returns the reason when it fails. */
async function saveAttachment(scope: MessageInput, attachment: Attachment, path: string): Promise<string | undefined> {
	try {
		await downloadToFile({ port: scope.rt.port, fileId: attachment.fileId, limit: scope.rt.downloadLimit }, path);
		return undefined;
	} catch (error) {
		scope.rt.log.warn("download_failed", { chat: scope.chatId, error: errorSummary(error) });
		return error instanceof DownloadError ? error.message : "the download failed";
	}
}

async function sniffImage(path: string): Promise<boolean> {
	const handle = await open(path, "r");
	try {
		const header = Buffer.alloc(4096);
		const { bytesRead } = await handle.read(header, 0, header.length, 0);
		return probeImage(header.subarray(0, bytesRead)) !== undefined;
	} finally {
		await handle.close();
	}
}

/**
 * Speech becomes text when speech-to-text is configured and works. Otherwise the audio is saved like any other file
 * and the model is told why there is no transcript.
 */
async function handleVoice(scope: MessageInput): Promise<void> {
	const voice = attachmentOf(scope.message);
	const stt = scope.rt.stt;
	if (voice === undefined || stt === undefined) {
		return handleAttachment(
			scope,
			"No transcript: speech-to-text is not configured (OPENAI_STT_API_KEY or DEEPGRAM_API_KEY).",
		);
	}
	if ((voice.fileSize ?? 0) > scope.rt.downloadLimit) return handleAttachment(scope);
	const result = await transcribe(scope, stt, voice.fileId, voice.mime ?? "audio/ogg");
	if (typeof result === "string") return handleAttachment(scope, `No transcript: ${result}`);
	const lang = result.language === undefined ? "" : `, lang=${result.language}`;
	// Echo only once admitted: a redelivered voice message (shutdown or crash before admit) is not echoed twice.
	if (await submitContent(scope, `[voice transcript${lang}] ${result.text}`))
		await reply(scope, `🎙 ${truncate(result.text, 4000)}`);
}

/** Pause before the second download attempt of a voice message. */
export const VOICE_RETRY_MS = 3000;

/**
 * The transcript, or the reason there is none. A failed Bot API download (not one that is too big) is tried once more;
 * when both fail, or the speech service fails, the `voiceFallback` hooks get the same message.
 */
async function transcribe(scope: MessageInput, stt: Stt, fileId: string, mime: string) {
	let lastError: unknown;
	for (let attempt = 1; attempt <= 2; attempt++) {
		const result = await transcribeOnce(scope, stt, fileId, mime, attempt);
		if (result.ok) return result.value;
		lastError = result.error;
		if (!result.retry || attempt === 2) break;
		await new Promise((resolve) => setTimeout(resolve, VOICE_RETRY_MS));
	}
	const fallback = await voiceFallback(scope);
	if (fallback !== undefined) return fallback;
	return lastError instanceof SttError ? sttFailureText(lastError.kind) : "the audio could not be downloaded.";
}

type Attempted = { ok: true; value: Transcript | string } | { ok: false; error: unknown; retry: boolean };

async function transcribeOnce(
	scope: MessageInput,
	stt: Stt,
	fileId: string,
	mime: string,
	attempt: number,
): Promise<Attempted> {
	try {
		const bytes = await downloadToMemory({ port: scope.rt.port, fileId, limit: scope.rt.downloadLimit });
		const transcript = await stt.transcribe(bytes, mime, AbortSignal.timeout(90_000));
		return { ok: true, value: transcript.text === "" ? "no speech was recognized." : transcript };
	} catch (error) {
		scope.rt.log.warn("voice_failed", { chat: scope.chatId, attempt, error: errorSummary(error) });
		const retry = error instanceof DownloadError && !/too big/.test(error.message);
		return { ok: false, error, retry };
	}
}

async function voiceFallback(scope: MessageInput): Promise<Transcript | undefined> {
	const message = scope.message;
	if (message === undefined || scope.rt.hooks.size === 0) return undefined;
	const voice = { chatId: scope.chatId, messageId: message.message_id, date: message.date };
	const fallback = await scope.rt.hooks.voiceFallback(voice);
	if (fallback !== undefined)
		scope.rt.log.info("voice_fallback_ok", { chat: scope.chatId, message: message.message_id });
	return fallback;
}
