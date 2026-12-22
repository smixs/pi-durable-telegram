import { tail } from "../format/escape.ts";
import { fenceStateAfter } from "../format/fence.ts";
import { markdownToTelegramHtml } from "../format/markdown-html.ts";
import { draftMarkdown } from "../format/rich.ts";
import type { Logger } from "../runtime/log.ts";
import { classifyTelegramError, TelegramApiError, telegramErrorSummary } from "../telegram/errors.ts";
import type { TelegramPort } from "../telegram/port.ts";
import { failureFields } from "./typing.ts";

const PREVIEW_CHARS = 3500;
export const EDIT_INTERVAL_MS = 1000;
/** A draft vanishes about 30 s after its last update; a quiet run (a long tool call) re-sends it this often. */
export const DRAFT_REFRESH_MS = 20_000;

export type IndicatorSettings = {
	background: boolean;
	label: string;
	kinds: readonly (readonly [string, string])[];
	kindOther: string;
	compacting: string;
	editMs: number;
	draftRefreshMs: number;
	typingMs: number;
};

/**
 * T2585: the indicator's settings. Read from the service environment, the same env file as every other setting; an
 * agent changes them there and restarts the service, no code change. Defaults are neutral.
 *
 *   PI_INDICATOR_BACKGROUND        on | off                   on
 *       Typing and a draft on runs without an owner's message (reminder, internal task, intake, helper report).
 *       off: such runs show nothing, as before T2585.
 *   PI_INDICATOR_LABEL             text with {kind}           ⚙ background: {kind}
 *       First line of a background draft.
 *   PI_INDICATOR_KINDS             prefix=kind,prefix=kind    remind:=reminder,internal:=internal task,in:=intake,helper-report:=helper report
 *       {kind} by the run's request-id prefix; the first matching prefix wins.
 *   PI_INDICATOR_KIND_OTHER        text                       background task
 *       {kind} when no prefix matches.
 *   PI_INDICATOR_COMPACTING        text                       🗜 compacting memory
 *       Line the draft shows while a compaction runs inside the run; empty: no line.
 *   PI_INDICATOR_EDIT_MS           1000..60000                1000
 *       Least time between two preview updates.
 *   PI_INDICATOR_DRAFT_REFRESH_MS  1000..29000                20000
 *       A quiet draft is re-sent this often (Telegram drops a draft about 30 s after its last update).
 *   PI_INDICATOR_TYPING_MS         1000..5000                 4500
 *       "typing…" is repeated this often (Telegram clears it after about 5 s).
 *
 * A value out of its range or malformed keeps the default and is named in `problems`.
 */
export const INDICATOR_DEFAULTS: Readonly<IndicatorSettings> = Object.freeze({
	background: true,
	label: "⚙ background: {kind}",
	kinds: Object.freeze([
		["remind:", "reminder"],
		["internal:", "internal task"],
		["in:", "intake"],
		["helper-report:", "helper report"],
	] as const),
	kindOther: "background task",
	compacting: "🗜 compacting memory",
	editMs: EDIT_INTERVAL_MS,
	draftRefreshMs: DRAFT_REFRESH_MS,
	typingMs: 4500,
});

const INDICATOR_RANGES: Record<string, readonly ["editMs" | "draftRefreshMs" | "typingMs", number, number]> = {
	PI_INDICATOR_EDIT_MS: ["editMs", 1000, 60_000],
	PI_INDICATOR_DRAFT_REFRESH_MS: ["draftRefreshMs", 1000, 29_000],
	PI_INDICATOR_TYPING_MS: ["typingMs", 1000, 5000],
};

/** Parse the indicator settings from `env`. Pure; returns the settings and the variables that kept their default. */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: ported as it runs on the live install; kept flat to stay comparable
export function indicatorSettings(env: NodeJS.ProcessEnv = process.env): {
	settings: IndicatorSettings;
	problems: string[];
} {
	const settings: IndicatorSettings = { ...INDICATOR_DEFAULTS };
	const problems: string[] = [];
	const background = env.PI_INDICATOR_BACKGROUND?.trim().toLowerCase();
	if (background === "off" || background === "on") settings.background = background === "on";
	else if (background !== undefined && background !== "") problems.push("PI_INDICATOR_BACKGROUND: on or off");
	if (env.PI_INDICATOR_LABEL !== undefined && env.PI_INDICATOR_LABEL.trim() !== "")
		settings.label = env.PI_INDICATOR_LABEL.trim();
	if (env.PI_INDICATOR_KINDS !== undefined && env.PI_INDICATOR_KINDS.trim() !== "") {
		const kinds = env.PI_INDICATOR_KINDS.split(",")
			.map((item) => item.trim())
			.filter((item) => item !== "");
		const pairs = kinds.map((item) => {
			const at = item.indexOf("=");
			return at > 0 && at < item.length - 1
				? ([item.slice(0, at).trim(), item.slice(at + 1).trim()] as const)
				: undefined;
		});
		if (pairs.every((pair) => pair !== undefined)) settings.kinds = pairs as (readonly [string, string])[];
		else problems.push("PI_INDICATOR_KINDS: prefix=kind pairs, comma-separated");
	}
	if (env.PI_INDICATOR_KIND_OTHER !== undefined && env.PI_INDICATOR_KIND_OTHER.trim() !== "")
		settings.kindOther = env.PI_INDICATOR_KIND_OTHER.trim();
	if (env.PI_INDICATOR_COMPACTING !== undefined) settings.compacting = env.PI_INDICATOR_COMPACTING.trim();
	for (const [variable, [key, min, max]] of Object.entries(INDICATOR_RANGES)) {
		const raw = env[variable]?.trim();
		if (raw === undefined || raw === "") continue;
		const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
		if (value >= min && value <= max) settings[key] = value;
		else problems.push(`${variable}: whole milliseconds ${min}..${max}`);
	}
	return { settings, problems };
}

/** The first line of a background run's draft, from the settings: its kind by the run's request-id prefix. */
export function backgroundLabel(requestId: string, settings: Readonly<IndicatorSettings> = INDICATOR_DEFAULTS): string {
	const found = settings.kinds.find(([prefix]) => requestId.startsWith(prefix));
	return settings.label.split("{kind}").join(found === undefined ? settings.kindOther : found[1]);
}

export type PreviewFrame = {
	readonly text: string;
	readonly hint: string | undefined;
	/** A background run's first line (T2585). */
	readonly label?: string;
	/** The compaction line while a compaction runs inside the run (T2585). */
	readonly compacting?: string | undefined;
};

export type PreviewOptions = {
	readonly port: TelegramPort;
	readonly chatId: number;
	readonly threadId?: number;
	readonly replyTo: number | undefined;
	readonly log: Logger;
	/** Existing preview message from an earlier invocation: edited, never re-sent. */
	readonly messageId: number | undefined;
	/** Stream as the native draft with this id instead; a refused first draft switches to editing a message. */
	readonly draftId?: number;
	/** Persist a newly sent preview's id before anything else happens to it. */
	readonly onCreated: (messageId: number) => Promise<void>;
	readonly signal?: AbortSignal;
	readonly now?: () => number;
	readonly intervalMs?: number;
	/** A quiet draft is re-sent this often (T2585); default `DRAFT_REFRESH_MS`. */
	readonly refreshMs?: number;
	/** A background run's preview: a draft only, never a sent or edited message (T2585). */
	readonly draftOnly?: boolean;
};

/** Render the visible part of a streaming answer: its tail, with the fence it is inside reopened, plus a tool hint. */
export function renderPreview(frame: PreviewFrame): string {
	let body = frame.text;
	if (body.length > PREVIEW_CHARS) {
		const kept = tail(body, PREVIEW_CHARS);
		const fence = fenceStateAfter(body.slice(0, body.length - kept.length), undefined);
		body = `${fence === undefined ? "" : `${fence.line}\n`}…${kept}`;
	}
	const hint = frame.hint === undefined ? "" : `\n\n⚙ ${frame.hint}`;
	// T2585: a background run shows what it is above the body; a compaction inside the run adds its own line.
	const label = frame.label === undefined ? "" : `${frame.label}\n\n`;
	const compacting = typeof frame.compacting === "string" && frame.compacting !== "" ? `\n\n${frame.compacting}` : "";
	return `${label}${body}${hint}${compacting}`.trim();
}

/**
 * Streams the answer as a native draft (empty frames show "Thinking…") or by editing one message: at most one update
 * in flight and one per interval, the newest frame wins, a 429 sets a cooldown and drops the frame. Never throws;
 * failures are logged.
 */
export class PreviewStreamer {
	readonly #o: PreviewOptions;
	readonly #now: () => number;
	#messageId: number | undefined;
	#latest: string | undefined;
	#lastSent: string | undefined;
	#draft: boolean;
	#draftShown = false;
	#refresh: NodeJS.Timeout | undefined;
	#lastEditAt = 0;
	#cooldownUntil = 0;
	#inFlight: Promise<void> | undefined;
	#timer: NodeJS.Timeout | undefined;
	#closed = false;

	constructor(options: PreviewOptions) {
		this.#o = options;
		this.#now = options.now ?? Date.now;
		this.#messageId = options.messageId;
		this.#draft = options.draftId !== undefined && options.messageId === undefined;
		// T2585: a background run's preview is a draft only; it never sends or edits a message.
		if (options.draftOnly === true && !this.#draft) this.#closed = true;
	}

	get messageId(): number | undefined {
		return this.#messageId;
	}

	push(frame: PreviewFrame): void {
		if (this.#closed) return;
		const rendered = renderPreview(frame);
		if (rendered === "" && !this.#draft) return;
		this.#latest = rendered;
		this.#schedule();
	}

	/** Stop streaming; waits for an in-flight send so a new preview id is persisted. */
	async close(): Promise<void> {
		this.#closed = true;
		clearTimeout(this.#timer);
		clearTimeout(this.#refresh);
		this.#timer = undefined;
		await this.#inFlight;
	}

	#schedule(): void {
		if (this.#timer !== undefined || this.#inFlight !== undefined || this.#closed) return;
		const interval = this.#o.intervalMs ?? EDIT_INTERVAL_MS;
		const wait = Math.max(0, this.#lastEditAt + interval - this.#now(), this.#cooldownUntil - this.#now());
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			this.#flush();
		}, wait);
		this.#timer.unref();
	}

	#flush(): void {
		const text = this.#latest;
		if (this.#closed || text === undefined || text === this.#lastSent || (text === "" && !this.#draft)) return;
		this.#lastEditAt = this.#now();
		this.#inFlight = this.#send(text).finally(() => {
			this.#inFlight = undefined;
			if (this.#latest !== this.#lastSent) this.#schedule();
		});
	}

	async #send(text: string): Promise<void> {
		try {
			await this.#deliver(text);
			this.#lastSent = text;
		} catch (error) {
			this.#handleError(error, text);
		}
	}

	async #deliver(text: string): Promise<void> {
		const { port, chatId, signal } = this.#o;
		if (this.#draft) {
			await port.sendDraft(chatId, this.#o.draftId ?? 0, draftMarkdown(text), signal, this.#o.threadId);
			this.#draftShown = true;
			this.#armRefresh();
			return;
		}
		const html = markdownToTelegramHtml(text, { autoCloseFence: true });
		const options = { fast: true };
		const id = this.#messageId;
		if (id !== undefined) {
			await withPlainFallback(
				() => port.editMessageText(chatId, id, html, { ...options, html: true }, signal),
				() => port.editMessageText(chatId, id, text, options, signal),
			);
			return;
		}
		const reply = {
			...options,
			...(this.#o.replyTo === undefined ? {} : { replyTo: this.#o.replyTo }),
			...(this.#o.threadId === undefined ? {} : { threadId: this.#o.threadId }),
		};
		const sent = await withPlainFallback(
			() => port.sendMessage(chatId, html, { ...reply, html: true }, signal),
			() => port.sendMessage(chatId, text, reply, signal),
		);
		this.#messageId = sent;
		await this.#o.onCreated(sent);
	}

	#armRefresh(): void {
		clearTimeout(this.#refresh);
		this.#refresh = setTimeout(() => {
			this.#lastSent = undefined;
			this.#schedule();
		}, this.#o.refreshMs ?? DRAFT_REFRESH_MS);
		this.#refresh.unref();
	}

	#handleError(error: unknown, text: string): void {
		const kind = classifyTelegramError(error);
		if (kind.kind === "not_modified") this.#lastSent = text;
		else if (kind.kind === "retry_after") {
			this.#cooldownUntil = this.#now() + kind.seconds * 1000;
			this.#o.log.info("preview_failed", { ...failureFields(this.#o.chatId, kind, error), draft: this.#draft });
		} else if (this.#draft && !this.#draftShown && error instanceof TelegramApiError) {
			// Telegram refused drafts here (not a private chat, an old API): edit a message for the rest of the run,
			// or, for a background run's draft-only preview, show no preview (T2585).
			this.#draft = false;
			this.#lastSent = undefined;
			if (this.#o.draftOnly === true) this.#closed = true;
			this.#o.log.info("draft_unavailable", telegramErrorSummary(error));
		} else if (kind.kind !== "aborted")
			this.#o.log.info("preview_failed", { ...failureFields(this.#o.chatId, kind, error), draft: this.#draft });
	}
}

/** Run `html`; when Telegram rejects the entities, run `plain` once instead. */
export async function withPlainFallback<T>(html: () => Promise<T>, plain: () => Promise<T>): Promise<T> {
	try {
		return await html();
	} catch (error) {
		if (classifyTelegramError(error).kind !== "parse_error") throw error;
		return plain();
	}
}
