import { Api, GrammyError, HttpError, InputFile } from "grammy";
import { TelegramApiError, TelegramUnavailable, TelegramUnknown } from "./errors.ts";
import type { BotCommandSpec, ChatAction, SendOptions, TelegramPort } from "./port.ts";
import { createRetryTransformer } from "./retry.ts";

export type GrammyPortOptions = {
	readonly token: string;
	readonly apiRoot: string;
	/** The bot's API instance (with retries); a separate instance without retries serves `fast` calls. */
	readonly api?: Api;
	/** Only advertise native stop where the channel consumes stopped_message_generation. */
	readonly canStopDrafts?: boolean;
};

/** Create the retrying Bot API client the bot and the port share. */
export function createRetryingApi(token: string, apiRoot: string): Api {
	const api = new Api(token, { apiRoot, timeoutSeconds: 75 });
	api.config.use(createRetryTransformer());
	return api;
}

/** `TelegramPort` over grammY's `Api`. Errors are translated to token-free `TelegramApiError` and friends. */
export function createGrammyPort(options: GrammyPortOptions): TelegramPort {
	const api = options.api ?? createRetryingApi(options.token, options.apiRoot);
	const fast = new Api(options.token, { apiRoot: options.apiRoot, timeoutSeconds: 30 });
	fast.config.use(createRetryTransformer({ fast: true }));
	const pick = (o: SendOptions) => (o.fast === true ? fast : api);
	return {
		sendMessage: (chatId, text, o, signal) =>
			o.rich === true
				? guard("sendRichMessage", async () => {
						const sent = await pick(o).sendRichMessage(chatId, { markdown: text }, replyExtra(o), grammySignal(signal));
						return sent.message_id;
					})
				: guard(
						"sendMessage",
						async () => (await pick(o).sendMessage(chatId, text, sendExtra(o), grammySignal(signal))).message_id,
					),
		editMessageText: (chatId, messageId, text, o, signal) =>
			guard("editMessageText", async () => {
				const content = o.rich === true ? { markdown: text } : text;
				await pick(o).editMessageText(
					chatId,
					messageId,
					content,
					o.html === true ? { parse_mode: "HTML" } : {},
					grammySignal(signal),
				);
			}),
		sendDraft: (chatId, draftId, markdown, signal, threadId) =>
			guard("sendRichMessageDraft", async () => {
				await fast.sendRichMessageDraft(
					chatId,
					draftId,
					{ markdown },
					{ can_stop: options.canStopDrafts ?? true, ...threadExtra(threadId) },
					grammySignal(signal),
				);
			}),
		answerCallbackQuery: (queryId, signal) =>
			guard("answerCallbackQuery", async () => {
				await fast.answerCallbackQuery(queryId, {}, grammySignal(signal));
			}),
		sendChatAction: (chatId, action: ChatAction, signal, threadId) =>
			guard("sendChatAction", async () => {
				await fast.sendChatAction(chatId, action, threadExtra(threadId), grammySignal(signal));
			}),
		sendPhoto: (chatId, path, caption, signal, threadId) =>
			guard(
				"sendPhoto",
				async () =>
					(await api.sendPhoto(chatId, new InputFile(path), captionExtra(caption, threadId), grammySignal(signal)))
						.message_id,
			),
		sendDocument: (chatId, path, caption, signal, threadId) =>
			guard(
				"sendDocument",
				async () =>
					(await api.sendDocument(chatId, new InputFile(path), captionExtra(caption, threadId), grammySignal(signal)))
						.message_id,
			),
		getFile: (fileId, signal) =>
			guard("getFile", async () => {
				const file = await api.getFile(fileId, grammySignal(signal));
				if (file.file_path === undefined) throw new TelegramApiError("getFile", 400, "file has no download path");
				return file.file_size === undefined ? { path: file.file_path } : { path: file.file_path, size: file.file_size };
			}),
		downloadFile: (filePath, signal) => fetch(`${options.apiRoot}/file/bot${options.token}/${filePath}`, { signal }),
		setMyCommands: (commands: readonly BotCommandSpec[]) =>
			guard("setMyCommands", async () => {
				await api.setMyCommands(commands.map((each) => ({ command: each.command, description: each.description })));
			}),
	};
}

type GrammySignal = Parameters<Api["getFile"]>[1];

/** grammY types signals with the abort-controller polyfill; native signals work at runtime. */
export function grammySignal(signal: AbortSignal | undefined): GrammySignal {
	return signal as unknown as GrammySignal;
}

function sendExtra(options: SendOptions) {
	return {
		...(options.html === true ? { parse_mode: "HTML" as const } : {}),
		...replyExtra(options),
		...(options.silent === true ? { disable_notification: true } : {}),
		link_preview_options: { is_disabled: true },
	};
}

function threadExtra(threadId?: number) {
	return threadId === undefined ? {} : { message_thread_id: threadId };
}

function replyExtra(options: SendOptions) {
	const reply =
		options.replyTo === undefined
			? {}
			: { reply_parameters: { message_id: options.replyTo, allow_sending_without_reply: true } };
	return { ...reply, ...threadExtra(options.threadId) };
}

function captionExtra(caption: string | undefined, threadId?: number) {
	return { ...(caption === undefined || caption === "" ? {} : { caption }), ...threadExtra(threadId) };
}

async function guard<T>(method: string, call: () => Promise<T>): Promise<T> {
	try {
		return await call();
	} catch (error) {
		throw translate(method, error);
	}
}

/** Rebuild grammY errors without payloads, URLs or causes, which may carry the token or user text. */
export function translate(method: string, error: unknown): unknown {
	if (error instanceof TelegramUnknown || error instanceof TelegramUnavailable || error instanceof TelegramApiError)
		return error;
	if (error instanceof GrammyError) {
		if (error.error_code >= 500) return new TelegramUnavailable(method, `HTTP ${error.error_code}`);
		return new TelegramApiError(method, error.error_code, error.description, error.parameters.retry_after);
	}
	if (error instanceof HttpError) return new TelegramUnavailable(method, "network error");
	return error;
}
