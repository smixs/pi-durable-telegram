import type { Logger } from "../runtime/log.ts";
import { classifyTelegramError, type TelegramErrorKind, telegramErrorSummary } from "../telegram/errors.ts";
import type { TelegramPort } from "../telegram/port.ts";

const TYPING_INTERVAL_MS = 4500;

/**
 * Repeats "typing…" every 4.5 s (or `intervalMs`, T2585) while on; Telegram clears it after about 5 s. A failure is
 * logged at info with its kind (T2585); a 429 pauses the pulse for `retry_after`.
 */
export class TypingPulse {
	readonly #port: TelegramPort;
	readonly #chatId: number;
	readonly #threadId: number | undefined;
	readonly #signal: AbortSignal | undefined;
	#timer: NodeJS.Timeout | undefined;
	readonly #log: Logger | undefined;
	#cooldownUntil = 0;
	readonly #now: () => number;
	readonly #intervalMs: number;

	constructor(
		port: TelegramPort,
		chatId: number,
		signal?: AbortSignal,
		log?: Logger,
		now: () => number = Date.now,
		intervalMs = TYPING_INTERVAL_MS,
		threadId?: number,
	) {
		this.#port = port;
		this.#chatId = chatId;
		this.#threadId = threadId;
		this.#signal = signal;
		this.#log = log;
		this.#now = now;
		this.#intervalMs = intervalMs;
	}

	set(on: boolean): void {
		if (on && this.#timer === undefined) {
			this.#tick();
			this.#timer = setInterval(() => this.#tick(), this.#intervalMs);
			this.#timer.unref();
		} else if (!on) this.stop();
	}

	stop(): void {
		if (this.#timer !== undefined) clearInterval(this.#timer);
		this.#timer = undefined;
	}

	#tick(): void {
		if (this.#signal?.aborted === true) {
			this.stop();
			return;
		}
		if (this.#now() < this.#cooldownUntil) return;
		this.#port
			.sendChatAction(this.#chatId, "typing", this.#signal, this.#threadId)
			.catch((error: unknown) => this.#failed(error));
	}

	#failed(error: unknown): void {
		const kind = classifyTelegramError(error);
		if (kind.kind === "aborted") return;
		if (kind.kind === "retry_after") this.#cooldownUntil = this.#now() + kind.seconds * 1000;
		this.#log?.info("typing_failed", failureFields(this.#chatId, kind, error));
	}
}

/** Log fields of a failed indicator call: chat, error kind, `retry_after` for a 429, and Telegram's code and text. */
export function failureFields(chatId: number, kind: TelegramErrorKind, error: unknown): Record<string, unknown> {
	return {
		chat: chatId,
		kind: kind.kind,
		...(kind.kind === "retry_after" ? { retry_after: kind.seconds } : {}),
		...telegramErrorSummary(error),
	};
}
