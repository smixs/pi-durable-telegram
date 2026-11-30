import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { type FauxProviderHandle, type FauxResponseFactory, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { LiveDoc } from "@earendil-works/pi-durable";
import { ChatMap, StopResume } from "../../src/channel/docs.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { lastUserText, toolCall, untilAborted } from "../helpers/faux-steps.ts";
import { textUpdate } from "../helpers/updates.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(faux: FauxProviderHandle) {
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const t = await startTestAgent({ dir, faux, port });
	cleanups.push(cleanup, () => t.close());
	return { t, port, dir };
}

const replyTo = (port: FakeTelegram, messageId: number) =>
	port.created(CHAT).find((m) => m.replyTo === messageId)?.text;

test("T-stop-steered: a message steered into the run that /stop ends is submitted again and answered", async () => {
	const faux = newFaux();
	const { t, port, dir } = await setup(faux);
	const flag = join(dir, "work", "go");
	let answeredText = "";
	// After the tool, the run streams until /stop; once the stop is in the transcript, the next request answers.
	const afterTool: FauxResponseFactory = (context, options, state, model) => {
		const stopped = context.messages.some((m) => m.role === "user" && lastUserText([m]) === "[/stop]");
		if (!stopped) return untilAborted(context, options, state, model);
		answeredText = lastUserText(context.messages);
		return fauxAssistantMessage("answer for next");
	};
	faux.setResponses([
		toolCall("bash", { command: `while [ ! -f ${flag} ]; do sleep 0.05; done; echo ok` }),
		afterTool,
		afterTool,
		afterTool,
	]);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "long job"));
	const id = await waitFor(async () => (await t.agent.harness.snapshot(ChatMap, BG))?.chats[String(CHAT)]);
	const run = async () => (await t.agent.harness.snapshot(LiveDoc, id as never, BG))?.run;
	await waitFor(run, { what: "run" });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "next"));
	await waitFor(async () => ((await t.agent.harness.snapshot(LiveDoc, id as never, BG))?.run ? true : undefined));
	writeFileSync(flag, "1");
	await waitFor(async () => ((await run())?.inputs.length ?? 0) >= 2, { what: "steered into the run" });

	await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "/stop"));
	await waitFor(() => replyTo(port, 2), { what: "the steered message is answered", timeoutMs: 15_000 });
	assert.equal(replyTo(port, 2), "answer for next");
	assert.equal(answeredText, "next");
	assert.equal(replyTo(port, 3), "Stopped. 1 queued message(s) will continue.");
	assert.deepEqual((await t.agent.harness.snapshot(StopResume, id as never, BG))?.ids ?? [], []);
});
