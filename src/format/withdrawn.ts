import type { ConversationAbortResult, ConversationId } from "@earendil-works/pi-durable";
import { truncate } from "./escape.ts";

const SHOWN = 5;
const START_LENGTH = 40;

/** The first words of a queued input, or a label for an input without text. */
export function startOf(content: unknown): string {
	const text =
		typeof content === "string"
			? content
			: Array.isArray(content)
				? content.flatMap((part) => (part?.type === "text" ? [String(part.text)] : [])).join(" ")
				: "";
	const flat = text.replace(/\s+/g, " ").trim();
	return flat === "" ? "[attachment]" : truncate(flat, START_LENGTH);
}

/** Do not echo messages from other conversations reached by an abort cascade. */
export function withdrawnStarts(result: ConversationAbortResult, conversationId: ConversationId): string[] {
	return result.withdrawn.flatMap((item) => (item.conversationId === conversationId ? [startOf(item.content)] : []));
}

export function withdrawnNotice(starts: readonly string[]): string | undefined {
	if (starts.length === 0) return undefined;
	const shown = starts.slice(0, SHOWN).map((start) => `«${start}»`);
	const more = starts.length > SHOWN ? ` and ${starts.length - SHOWN} more` : "";
	return `Dropped without an answer (${starts.length}): ${shown.join(", ")}${more}. Send again what still matters.`;
}

export function withWithdrawn(text: string, starts: readonly string[]): string {
	const notice = withdrawnNotice(starts);
	return notice === undefined ? text : `${text}\n${notice}`;
}
