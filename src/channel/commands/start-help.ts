import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { splitPlain } from "../../format/chunk.ts";
import type { BotCommandSpec } from "../../telegram/port.ts";
import { recordKey } from "../intake.ts";
import { type MessageScope, reply } from "../scope.ts";
import { COMMANDS } from "./list.ts";

export function helpText(voice: boolean, pluginCommands: readonly BotCommandSpec[] = []): string {
	return [
		"I am a personal coding agent running on your server. Write a task and I work on it in the working directory.",
		"",
		...[...COMMANDS, ...pluginCommands].map((command) => `/${command.command} - ${command.description}`),
		"",
		"Photos and documents are saved to inbox/ and I can look at them. I can send files back.",
		voice ? "Voice messages are transcribed." : "Voice messages are off (no DEEPGRAM_API_KEY).",
		"Messages sent while I work are queued and answered in order.",
	].join("\n");
}

/** /start and /help: record the key, then reply, in several messages when plugin commands make the list long. */
export async function runHelp(scope: MessageScope): Promise<void> {
	if (!(await recordKey(scope.conversation, scope.key, BG, scope.updateId))) return;
	const text = helpText(
		scope.rt.stt !== undefined,
		scope.rt.hooks.commands().map((command) => ({ command: command.command, description: command.description })),
	);
	for (const part of splitPlain(text)) await reply(scope, part);
}
