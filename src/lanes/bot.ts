import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Conversation, Harness, Tx } from "@earendil-works/pi-durable";
import type { Api } from "grammy";
import type { CallbackQuery, Update } from "grammy/types";
import { StartupError } from "../agent/models.ts";
import { checkAccess } from "../channel/access.ts";
import { isTopicServiceOnly, routable, topicId } from "../channel/classify.ts";
import type { AgentDefaults } from "../channel/conversations.ts";
import { Buttons, buttonMessageKey, messageKey } from "../channel/docs.ts";
import { dispatchMessage, type MessageInput } from "../channel/handlers.ts";
import { ChannelHookSet } from "../channel/hooks.ts";
import { callbackContent, markChoice } from "../channel/tap.ts";
import { BOT_TOKEN_PATTERN, type Config } from "../config/schema.ts";
import { createDeliverTask, type DeliverTask } from "../delivery/task.ts";
import type { DeliverInput, DeliveryDeps } from "../delivery/types.ts";
import { isFatalHarnessError } from "../runtime/fatal.ts";
import { staffName } from "../runtime/texts.ts";
import { DOWNLOAD_LIMIT_BYTES } from "../telegram/download.ts";
import { TelegramApiError } from "../telegram/errors.ts";
import { createGrammyPort, createRetryingApi, grammySignal, translate } from "../telegram/grammy-port.ts";
import type { TelegramPort } from "../telegram/port.ts";
import { prepareActivity } from "./activity.ts";
import { readTokenFile } from "./auth.ts";
import { LaneBotCursor, LaneLedger, LaneSubmissionScope } from "./docs.ts";
import type { Lanes } from "./lanes.ts";

const POLL_RETRY_MS = 5000;
// Telegram can change the update sequence after a week idle. Stop acknowledging the old offset before that.
const OFFSET_TTL_MS = 6 * 24 * 60 * 60 * 1000;

/** Only an accessible, ordinary private chat message can enter the shared staff lane. */
function staffMessage(update: Update): boolean {
	const source = update.message ?? update.callback_query?.message;
	return routable(source) && !topicId(source) && !isTopicServiceOnly(source);
}

type Binding = { id: string; api: Api; port: TelegramPort; enabled: boolean; activity: boolean };

function readBinding(env: Readonly<Record<string, string | undefined>>, config: Config): Binding | undefined {
	if (env.PI_LANES !== "1") return undefined;
	const allowPath = env.PI_LANES_ALLOW ?? join(config.dataDir, "lanes.json");
	let entry: { enabled?: unknown; activity?: unknown; tokenFile?: unknown } | undefined;
	try {
		entry = JSON.parse(readFileSync(allowPath, "utf8"))?.bots?.sh;
	} catch {
		// Match the lane allow/producer readers for missing or malformed configuration.
		return undefined;
	}
	if (entry?.enabled !== true && entry?.activity !== true) return undefined;
	const token = readBotToken(entry.tokenFile, allowPath);
	const id = token.slice(0, token.indexOf(":"));
	if (config.botToken.startsWith(`${id}:`))
		throw new StartupError("lanes.json bots.sh must use a different token from the main bot", 1);
	const apiRoot = config.telegramApiRoot ?? "https://api.telegram.org";
	const api = createRetryingApi(token, apiRoot);
	return {
		id,
		api,
		port: createGrammyPort({ token, apiRoot, api, canStopDrafts: false }),
		enabled: entry.enabled === true,
		activity: entry.activity === true,
	};
}

function readBotToken(file: unknown, allowPath: string): string {
	if (typeof file !== "string" || file.trim() === "")
		throw new StartupError("lanes.json bots.sh requires tokenFile for polling or activity", 1);
	const name = file.trim();
	const path = name.startsWith("~/") ? join(homedir(), name.slice(2)) : resolve(dirname(allowPath), name);
	let token: string;
	try {
		token = readTokenFile(path);
	} catch (error) {
		throw new StartupError(`lanes.json bots.sh: ${(error as Error).message}`, 1);
	}
	if (!BOT_TOKEN_PATTERN.test(token)) throw new StartupError("lanes.json bots.sh has an invalid Telegram bot token", 1);
	return token;
}

type Options = Omit<DeliveryDeps, "port" | "harness" | "hooks"> & {
	defaults: AgentDefaults;
	stt: MessageInput["rt"]["stt"];
	downloadLimit?: number;
	now: () => number;
};

/** Register the separate durable delivery even when disabled, so an unfinished reply can wait for its own bot. */
export function prepareLaneBot(env: Readonly<Record<string, string | undefined>>, config: Config, options: Options) {
	const binding = readBinding(env, config);
	const allowed = new Set(config.allowedUserIds);
	let harness: Harness | undefined;
	const activityChat = Number(env.PI_LANES_PI_CHAT ?? config.allowedUserIds[0]);
	if (binding?.activity && !allowed.has(activityChat))
		throw new StartupError("lanes.json bots.sh activity requires PI_LANES_PI_CHAT to be an allowed user", 1);
	const activity = prepareActivity(
		binding?.activity ? { botId: binding.id, chatId: activityChat } : undefined,
		binding?.port,
		options.log,
		() => harness,
	);
	const task = createDeliverTask({
		name: "tg.lane-deliver",
		log: options.log,
		onFatal: options.onFatal,
		route: (input) => {
			if (!binding?.enabled || input.laneBotId !== binding.id || !allowed.has(input.chatId)) return undefined;
			return {
				...options,
				port: () => binding.port,
				harness: () => {
					if (harness === undefined) throw new Error("Lane bot delivery used before open");
					return harness;
				},
			};
		},
	});
	return {
		task,
		activity,
		open(opened: Harness, lanes: Lanes | undefined): LaneBot | undefined {
			harness = opened;
			return !binding?.enabled || lanes === undefined
				? undefined
				: new LaneBot({ binding, harness: opened, lanes, task, allowed, options });
		},
	};
}

type Cursor = { next?: number; receivedAt?: number };

function nextOffset(cursor: Cursor | undefined, now: number): number {
	return cursor?.receivedAt !== undefined && now - cursor.receivedAt < OFFSET_TTL_MS ? (cursor.next ?? 0) : 0;
}

type LaneBotDeps = {
	binding: Binding;
	harness: Harness;
	lanes: Lanes;
	task: DeliverTask;
	allowed: ReadonlySet<number>;
	options: Options;
};

export class LaneBot {
	readonly #hooks = new ChannelHookSet();
	#controller: AbortController | undefined;
	#running: Promise<void> | undefined;

	readonly #deps: LaneBotDeps;

	constructor(deps: LaneBotDeps) {
		this.#deps = deps;
	}

	start(): void {
		if (this.#running !== undefined) return;
		this.#controller = new AbortController();
		this.#running = this.#poll(this.#controller.signal);
	}

	async stop(): Promise<void> {
		this.#controller?.abort();
		await this.#running;
		this.#running = undefined;
	}

	async #poll(signal: AbortSignal): Promise<void> {
		const { options } = this.#deps;
		let online = false;
		while (!signal.aborted) {
			try {
				await this.#pollBatch(signal, online);
				online = true;
			} catch (error) {
				if (signal.aborted) return;
				if (isFatalHarnessError(error)) {
					options.onFatal("storage failure while polling the lane bot", error);
					return;
				}
				online = false;
				await this.#backoff(error, signal);
			}
		}
	}

	async #pollBatch(signal: AbortSignal, online: boolean): Promise<void> {
		const { binding, harness, options } = this.#deps;
		const cursor = await harness.snapshot(LaneBotCursor, binding.id, BG);
		let offset = nextOffset(cursor, options.now());
		const updates = await binding.api.getUpdates(
			{ offset, timeout: 30, allowed_updates: ["message", "callback_query"] },
			grammySignal(signal),
		);
		if (!online && !signal.aborted)
			options.log.info("lane_bot_polling", { lane: "sh", bot_id: binding.id, offset, updates: updates.length });
		if (updates.length > 0)
			options.log.info("lane_bot_batch_received", { lane: "sh", bot_id: binding.id, offset, updates: updates.length });
		for (const update of updates) {
			if (signal.aborted) break;
			if (update.update_id < offset) continue;
			await this.#handleWithLog(update, signal);
			offset = update.update_id + 1;
		}
	}

	async #handleWithLog(update: Update, signal: AbortSignal): Promise<void> {
		try {
			await this.#handle(update, signal);
		} catch (error) {
			if (!signal.aborted)
				this.#deps.options.log.warn("lane_bot_update_failed", {
					lane: "sh",
					bot_id: this.#deps.binding.id,
					update_id: update.update_id,
					error: error instanceof Error ? error.name : "unknown",
				});
			throw error;
		}
	}

	async #backoff(error: unknown, signal: AbortSignal): Promise<void> {
		const { log } = this.#deps.options;
		const failure = translate("getUpdates", error);
		const api = failure instanceof TelegramApiError ? failure : undefined;
		if (api?.code === 409) {
			log.warn("lane_bot_polling_conflict", {
				lane: "sh",
				code: 409,
				reason: "another poller or webhook owns this token (409 Conflict); retrying",
			});
		} else {
			log.warn("lane_bot_poll_retry", { lane: "sh", code: api?.code });
		}
		await sleep(Math.max(POLL_RETRY_MS, (api?.retryAfter ?? 0) * 1000), undefined, { signal }).catch(() => undefined);
	}

	async #handle(update: Update, signal: AbortSignal): Promise<void> {
		const { allowed, binding, harness, lanes, options } = this.#deps;
		const access = checkAccess(update, allowed);
		if (!access.allowed) {
			options.log.info("lane_bot_update_ignored", access.fields);
			await harness.commit((tx) => this.#advance(tx, update.update_id), BG);
			return;
		}
		const { chatId } = access;
		// This bot is bound to one staff conversation, never to a private topic.
		// Advance even on a skipped update; an inaccessible tap has no reliable address.
		if (!staffMessage(update)) {
			await harness.commit((tx) => this.#advance(tx, update.update_id), BG);
			if (update.callback_query) await this.#answer(update.callback_query, chatId, signal);
			return;
		}
		const id = await lanes.shConversation(BG, options.defaults);
		const conversation = await harness.conversation(id, BG);
		if (conversation === undefined) throw new Error(`${staffName()} conversation is missing`);
		if (update.callback_query !== undefined)
			return this.#callback(conversation, chatId, update.update_id, update.callback_query, signal);
		const message = update.message;
		if (message === undefined) {
			await harness.commit((tx) => this.#advance(tx, update.update_id), BG);
			return;
		}
		const key = messageKey(chatId, message.message_id, message.date);
		await dispatchMessage({
			rt: {
				harness,
				port: binding.port,
				log: options.log,
				hooks: this.#hooks,
				workdir: lanes.shWorkdir,
				stt: options.stt,
				downloadLimit: options.downloadLimit ?? DOWNLOAD_LIMIT_BYTES,
				now: () => new Date(options.now()),
			},
			conversation,
			message,
			chatId,
			messageId: message.message_id,
			laneBotId: binding.id,
			admit: (content) => this.#admit(conversation, update.update_id, key, chatId, message.message_id, content),
		});
	}

	async #callback(
		conversation: Conversation,
		chatId: number,
		updateId: number,
		query: CallbackQuery,
		signal: AbortSignal,
	) {
		const message = query.message;
		if (query.data === undefined || message === undefined) {
			await this.#deps.harness.commit((tx) => this.#advance(tx, updateId), BG);
		} else {
			const messageId = message.message_id;
			const address = { chatId, laneBotId: this.#deps.binding.id };
			const button = buttonMessageKey(address, messageId);
			const sent = (await this.#deps.harness.snapshot(Buttons, conversation.id, BG))?.messages[String(button)];
			const content = callbackContent(query.data, sent ?? ("text" in message ? (message.text ?? "") : ""));
			const admitted = await this.#admit(
				conversation,
				updateId,
				`cq:${chatId}:${query.id}`,
				chatId,
				messageId,
				content,
			);
			if (admitted && sent !== undefined)
				await markChoice({ port: this.#deps.binding.port, log: this.#deps.options.log }, conversation, {
					...address,
					messageId,
					sent,
					data: query.data,
				});
		}
		await this.#answer(query, chatId, signal);
	}

	async #answer(query: CallbackQuery, chatId: number, signal: AbortSignal) {
		await this.#deps.binding.port.answerCallbackQuery(query.id, signal).catch(() => {
			if (!signal.aborted) this.#deps.options.log.debug("lane_bot_callback_answer_failed", { chat: chatId });
		});
	}

	async #advance(tx: Tx, updateId: number): Promise<boolean> {
		const cursor = await tx.doc(LaneBotCursor, this.#deps.binding.id, null);
		const now = this.#deps.options.now();
		if (updateId < nextOffset(cursor, now)) return false;
		cursor.next = updateId + 1;
		cursor.receivedAt = now;
		return true;
	}

	async #admit(
		conversation: Conversation,
		updateId: number,
		key: string,
		chatId: number,
		messageId: number,
		content: string,
	) {
		const requestId = `internal:tg-sh:${this.#deps.binding.id}:${key}`;
		const admitted = await conversation.commit(async (tx) => {
			if (!(await this.#advance(tx, updateId))) return false;
			const ledger = await tx.doc(LaneLedger, requestId, null);
			if (ledger.lane !== undefined) return false;
			const input: DeliverInput = {
				laneBotId: this.#deps.binding.id,
				chatId,
				messageId,
				requestId,
				content,
				whenBusy: "followUp",
			};
			const submissionId = await conversation.admit(tx, { type: "input", requestId, content, whenBusy: "followUp" });
			Object.assign(ledger, {
				lane: "sh",
				cls: "owner",
				src: "telegram",
				id: requestId,
				submissionId,
				at: this.#deps.options.now(),
			});
			Object.assign(await tx.doc(LaneSubmissionScope, String(submissionId), null), {
				scope: requestId,
				src: "telegram",
				id: requestId,
				kind: "input",
			});
			await tx.createTask(this.#deps.task, input, { ownership: { kind: "conversation" }, background: true });
			return true;
		}, BG);
		this.#deps.options.log.info(admitted ? "lane_bot_message_admitted" : "lane_bot_message_duplicate", {
			lane: "sh",
			bot_id: this.#deps.binding.id,
			update_id: updateId,
			message_id: messageId,
		});
		return admitted;
	}
}
