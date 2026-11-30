import type { Transcript } from "../media/stt.ts";

/**
 * Channel hooks: an owner's own rules for how answers reach Telegram, kept outside this package so an upgrade never
 * erases them. A plugin registers them with `ctx.channel(hooks)`; several plugins may register, each hook runs in
 * load order. Every hook is optional and synchronous except `voiceFallback`. A hook that throws is logged and treated
 * as absent for that call: the answer is sent as it would be without hooks.
 */
export type ChannelHooks = {
	/** Rich mode: replaces the system prompt's default guidance on questions and buttons. The last one registered wins. */
	readonly choicesGuide?: string;
	/** Rich mode: rewrites an answer's Markdown before it is split into messages; a line `===PART===` starts a new message. */
	readonly prepareAnswer?: (text: string) => string;
	/**
	 * True keeps the final answer unsent. `inputs` are the texts of the turn's user entries since the previous final
	 * answer, newest first, including `input`, the delivery's own input. Asked once per answer, before anything is sent.
	 */
	readonly keepQuiet?: (turn: AnswerTurn) => boolean;
	/**
	 * Rules the answer breaks, as one request to rewrite it, or undefined when it is fine. Asked once per answer; when
	 * it returns text, the request goes to the agent as a follow-up and its new answer is sent instead, checked once more
	 * but never rewritten twice. `rewrite` is true for that second check. Return `{ request, rules }` to have the broken
	 * rules' names logged with the rewrite (`answer_check_rewrite`, `answer_check_second_failure`).
	 */
	readonly checkAnswer?: (turn: AnswerTurn & { readonly rewrite: boolean }) => AnswerCheck | string | undefined;
	/** Every Bot API download or speech service attempt failed: another way to transcribe the same voice message. */
	readonly voiceFallback?: (voice: VoiceMessage) => Promise<Transcript | undefined>;
	/** False: the live preview shows the agent's progress and tool hints, not the partial answer text. Any false wins. */
	readonly previewText?: boolean;
};

export type AnswerTurn = {
	readonly text: string;
	readonly conversationId: number;
	readonly chatId: number;
	/** The delivery's request id: `tg:<chat>:<message>` for a message, `tg:<chat>:cq:<id>` for a tap. */
	readonly requestId: string;
	readonly input: string;
	readonly inputs: readonly string[];
};

export type AnswerCheck = { readonly request: string; readonly rules?: readonly string[] };

export type VoiceMessage = { readonly chatId: number; readonly messageId: number; readonly date: number };

type Warn = (event: string, fields: Record<string, unknown>) => void;

/** The registered hooks, read at call time so plugins loaded after the channel still take effect. */
export class ChannelHookSet {
	readonly #hooks: ChannelHooks[] = [];
	#warn: Warn = () => {};

	register(hooks: ChannelHooks): void {
		this.#hooks.push(hooks);
	}

	setWarn(warn: Warn): void {
		this.#warn = warn;
	}

	get size(): number {
		return this.#hooks.length;
	}

	choicesGuide(): string | undefined {
		let guide: string | undefined;
		for (const hooks of this.#hooks) if (typeof hooks.choicesGuide === "string") guide = hooks.choicesGuide;
		return guide;
	}

	previewText(): boolean {
		return !this.#hooks.some((hooks) => hooks.previewText === false);
	}

	get asksQuiet(): boolean {
		return this.#hooks.some((hooks) => hooks.keepQuiet !== undefined);
	}

	get checksAnswers(): boolean {
		return this.#hooks.some((hooks) => hooks.checkAnswer !== undefined);
	}

	prepareAnswer(text: string): string {
		let out = text;
		for (const hooks of this.#hooks) {
			if (hooks.prepareAnswer === undefined) continue;
			try {
				const next = hooks.prepareAnswer(out);
				if (typeof next === "string") out = next;
			} catch (error) {
				this.#warn("hook_failed", { hook: "prepareAnswer", error: String(error) });
			}
		}
		return out;
	}

	keepQuiet(turn: AnswerTurn): boolean {
		for (const hooks of this.#hooks) {
			if (hooks.keepQuiet === undefined) continue;
			try {
				if (hooks.keepQuiet(turn) === true) return true;
			} catch (error) {
				this.#warn("hook_failed", { hook: "keepQuiet", error: String(error) });
			}
		}
		return false;
	}

	checkAnswer(turn: AnswerTurn & { readonly rewrite: boolean }): AnswerCheck | undefined {
		const requests: string[] = [];
		const rules: string[] = [];
		for (const hooks of this.#hooks) {
			if (hooks.checkAnswer === undefined) continue;
			try {
				const found = asCheck(hooks.checkAnswer(turn));
				if (found === undefined) continue;
				requests.push(found.request);
				rules.push(...(found.rules ?? []));
			} catch (error) {
				this.#warn("hook_failed", { hook: "checkAnswer", error: String(error) });
			}
		}
		if (requests.length === 0) return undefined;
		const request = requests.join("\n");
		return rules.length === 0 ? { request } : { request, rules };
	}

	async voiceFallback(voice: VoiceMessage): Promise<Transcript | undefined> {
		for (const hooks of this.#hooks) {
			if (hooks.voiceFallback === undefined) continue;
			try {
				const transcript = await hooks.voiceFallback(voice);
				if (transcript !== undefined && typeof transcript.text === "string" && transcript.text.trim() !== "")
					return transcript;
			} catch (error) {
				this.#warn("hook_failed", { hook: "voiceFallback", error: String(error) });
			}
		}
		return undefined;
	}
}

/** A hook's answer as a check with a non-blank request, or undefined. */
function asCheck(found: AnswerCheck | string | undefined): AnswerCheck | undefined {
	const check = typeof found === "string" ? { request: found } : found;
	if (typeof check?.request !== "string" || check.request.trim() === "") return undefined;
	return { ...check, request: check.request.trim() };
}
