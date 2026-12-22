import type { JsonValue } from "@earendil-works/chord/json";
import type { Harness, ModelRef } from "@earendil-works/pi-durable";
import type { ChannelHookSet } from "../channel/hooks.ts";
import type { FatalHandler } from "../runtime/fatal.ts";
import type { Logger } from "../runtime/log.ts";
import type { TelegramPort } from "../telegram/port.ts";

export type DeliverInput = {
	chatId: number;
	/** Absent for the main chat and existing durable tasks. */
	threadId?: number;
	/** The user's Telegram message; the answer replies to it. Absent for a wake that answers no message (a reminder). */
	messageId?: number;
	/** Durable request id of the submission: `tg:<chat>:<message>` (`remind:<id>:<due>` for a reminder). */
	requestId: string;
	/** Public Telegram bot id for a lane reply. Main-channel deliveries omit it. */
	laneBotId?: string;
	/** pi-ai `UserInput`. */
	content: JsonValue;
	/** Busy conversation: a person steers the current run (default); a machine input waits for its end (Д3). */
	whenBusy?: "steer" | "followUp";
};

export type Preview = { messageId: number };

export type Outcome =
	| { kind: "answer"; entryId: number }
	| { kind: "unanswered"; reason: string; detail?: string }
	| { kind: "shared"; entryId: number };

/** `resubmit`: how many times /stop sent this message back after stopping the run it was steered into. */
export type WaitState = { phase: "wait"; submissionId?: number; preview?: Preview; resubmit?: number };

export type SendState = {
	phase: "send";
	outcome: Outcome;
	preview?: Preview;
	/** Chunks delivered (or given up on) so far. */
	sent: number;
	/** Index of a non-idempotent send started but not recorded: after a crash chunk 0 is sent again, others skipped. */
	inFlight?: number;
	messageIds: number[];
	/** Retry counters survive durable sleeps and process restarts. */
	editAttempts?: number;
	rateLimitWaits?: number;
	previewSkipped?: boolean;
	/** Some chunk's outcome is unknown. */
	unknown?: boolean;
	/** Telegram rejected the rich message at this chunk: the rest of the answer goes out as HTML. */
	htmlFrom?: number;
	/** The owner's answer check (`checkAnswer` hooks): a pending rewrite request, a rewritten answer, or done. */
	answerCheck?: {
		checked?: true;
		request?: string;
		retried?: true;
		allowQuiet?: true;
		originalEntryId?: number;
		/** Another turn answered before this rewrite settled: the rewrite is kept unsent (T2533). */
		staleRewrite?: true;
	};
};

export type DeliverState = WaitState | SendState;

/** What delivery needs from the running channel; getters, because tasks are defined before the Harness opens. */
export type DeliveryDeps = {
	readonly port: () => TelegramPort;
	readonly harness: () => Harness;
	readonly log: Logger;
	readonly model: ModelRef;
	readonly onFatal: FatalHandler;
	/** Answers go out as rich messages and stream as native drafts. */
	readonly rich?: boolean;
	readonly previewIntervalMs?: number;
	/** Environment the indicator settings are read from (T2585); default `process.env`. */
	readonly indicatorEnv?: NodeJS.ProcessEnv;
	/** Pauses between final preview edits during a Telegram outage (default `EDIT_RETRY_DELAYS_MS`). */
	readonly editRetryDelaysMs?: readonly number[];
	/** The owner's channel hooks: quiet answers, answer checks, answer rewriting, preview text. */
	readonly hooks?: ChannelHookSet;
	/** Settings read at delivery time (`PI_OWNER_WHEN_BUSY`); the service environment when absent. */
	readonly env?: Readonly<Record<string, string | undefined>>;
};
