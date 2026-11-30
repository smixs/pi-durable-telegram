import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { type FauxProviderHandle, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { type Stt, SttError } from "../../src/media/stt.ts";
import { CHAT, newFaux, startTestAgent, type TestAgent, tempDir } from "../helpers/agent.ts";
import { sleep, waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { lastUserText, observe, words } from "../helpers/faux-steps.ts";
import { textUpdate, voiceUpdate } from "../helpers/updates.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A local plugin file that registers `hooks` (JavaScript source of an object literal) through `ctx.channel()`. */
async function setup(
	faux: FauxProviderHandle,
	hooks: string,
	options: { rich?: boolean; stt?: Stt } = {},
): Promise<{ t: TestAgent; port: FakeTelegram }> {
	const { dir, cleanup } = await tempDir();
	const plugin = join(dir, "rules.mjs");
	await writeFile(plugin, `export default (ctx) => { ctx.channel(${hooks}); return { name: "owner-rules" }; };\n`);
	const port = new FakeTelegram();
	const config = { PI_PLUGINS: plugin, ...(options.rich === true ? { TELEGRAM_RICH: "auto" } : {}) };
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config,
		deps: options.stt === undefined ? {} : { stt: options.stt },
	});
	cleanups.push(cleanup, () => t.close());
	return { t, port };
}

const delivered = (t: TestAgent, count = 1) =>
	waitFor(() => t.logs.filter((line) => line.includes("info delivered")).length >= count, { what: "delivered" });

test("hooks: a plugin registers channel hooks and the load is logged", async () => {
	const faux = newFaux();
	faux.setResponses([fauxAssistantMessage("plain")]);
	const { t, port } = await setup(faux, "{ prepareAnswer: (text) => text }");
	assert.ok(t.logs.some((line) => line.includes("channel_hooks")));
	assert.deepEqual(t.agent.plugins.report.problems, []);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "hi"));
	await waitFor(() => port.textsIn(CHAT).includes("plain"));
});

test("checkAnswer: a broken rule asks the agent once to rewrite; only the rewritten answer is sent", async () => {
	const faux = newFaux();
	const seen: string[] = [];
	faux.setResponses([
		fauxAssistantMessage("bad answer"),
		observe((messages) => seen.push(lastUserText(messages)), fauxAssistantMessage("still bad")),
	]);
	const { t, port } = await setup(
		faux,
		`{ checkAnswer: (turn) => turn.text.startsWith("🟢") ? undefined : "start with 🟢, rewrite (" + turn.inputs.length + ")" }`,
	);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "question"));
	await delivered(t);
	assert.deepEqual(seen, ["start with 🟢, rewrite (1)"], "the rewrite request reached the agent");
	assert.deepEqual(port.textsIn(CHAT), ["still bad"], "the second failure goes out as it is; the first never does");
	assert.ok(t.logs.some((line) => line.includes("answer_check_second_failure")));
});

test("checkAnswer: an answer that passes goes out without a rewrite", async () => {
	const faux = newFaux();
	faux.setResponses([fauxAssistantMessage("🟢 fine")]);
	const { t, port } = await setup(faux, `{ checkAnswer: (turn) => turn.text.startsWith("🟢") ? undefined : "x" }`);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "question"));
	await delivered(t);
	assert.deepEqual(port.textsIn(CHAT), ["🟢 fine"]);
	assert.equal(faux.state.callCount, 1);
});

test("keepQuiet: the hook keeps a quiet answer unsent; other answers go out", async () => {
	const faux = newFaux();
	faux.setResponses([fauxAssistantMessage("🔇 nothing new"), fauxAssistantMessage("real news")]);
	const { t, port } = await setup(
		faux,
		`{ keepQuiet: (turn) => turn.text.startsWith("🔇") && turn.inputs.every((input) => input.startsWith("[tick")) }`,
	);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "[tick] check"));
	await waitFor(() => t.logs.some((line) => line.includes("quiet_answer_kept")));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "and now?"));
	await waitFor(() => port.textsIn(CHAT).includes("real news"));
	assert.deepEqual(port.textsIn(CHAT), ["real news"]);
});

test("prepareAnswer: rich answers are rewritten, and ===PART=== starts a new message", async () => {
	const faux = newFaux();
	faux.setResponses([fauxAssistantMessage("first\n\nsecond")]);
	const { t, port } = await setup(faux, `{ prepareAnswer: (text) => text.replace("\\n\\n", "\\n===PART===\\n") }`, {
		rich: true,
	});
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "two parts"));
	await delivered(t);
	assert.deepEqual(
		port.created(CHAT).map((message) => message.text),
		["first", "second"],
	);
});

test("previewText false: the live preview never shows the partial answer text", async () => {
	const faux = newFaux({ tokensPerSecond: 150 });
	const answer = words(120);
	faux.setResponses([fauxAssistantMessage(answer)]);
	const { t, port } = await setup(faux, "{ previewText: false }", { rich: true });
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "long"));
	await delivered(t);
	assert.ok(
		port.drafts.every((draft) => !draft.markdown.includes("word0")),
		"no streamed text in drafts",
	);
	assert.deepEqual(
		port.created(CHAT).map((message) => message.text),
		[answer],
	);
});

test("voiceFallback: when the speech service fails, the hook transcribes the same message", async () => {
	const faux = newFaux();
	let seen = "";
	faux.setResponses([observe((messages) => (seen = lastUserText(messages)), fauxAssistantMessage("ok"))]);
	const stt: Stt = {
		transcribe: async () => {
			throw new SttError("unavailable", "down");
		},
	};
	const { t, port } = await setup(
		faux,
		`{ voiceFallback: async (voice) => ({ text: "from fallback " + voice.messageId, language: "ru" }) }`,
		{ stt },
	);
	port.files.set("v1", new Uint8Array([1, 2]));
	await t.agent.channel.handleUpdate(voiceUpdate(CHAT, 7, "v1", 2));
	await waitFor(() => port.textsIn(CHAT).includes("ok"));
	assert.equal(seen, "[voice transcript, lang=ru] from fallback 7");
});

test("a hook that throws is skipped: the answer goes out as without hooks", async () => {
	const faux = newFaux();
	faux.setResponses([fauxAssistantMessage("still delivered")]);
	const { t, port } = await setup(
		faux,
		`{ checkAnswer: () => { throw new Error("boom"); }, keepQuiet: () => { throw new Error("boom"); } }`,
	);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "hi"));
	await waitFor(() => port.textsIn(CHAT).includes("still delivered"));
	await sleep(20);
	assert.ok(t.logs.some((line) => line.includes("hook_failed")));
});

test("keepQuiet still applies after a check that did not ask for a rewrite; rules are logged with a rewrite", async () => {
	const faux = newFaux();
	faux.setResponses([fauxAssistantMessage("🔇 quiet"), fauxAssistantMessage("bad"), fauxAssistantMessage("🟢 good")]);
	const { t, port } = await setup(
		faux,
		`{ keepQuiet: (turn) => turn.text.startsWith("🔇"),
		   checkAnswer: (turn) => turn.text.startsWith("🔇") || turn.text.startsWith("🟢") ? undefined : { request: "fix", rules: ["color"] } }`,
	);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "[tick]"));
	await waitFor(() => t.logs.some((line) => line.includes("quiet_answer_kept")));
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "question"));
	await waitFor(() => port.textsIn(CHAT).includes("🟢 good"));
	assert.deepEqual(port.textsIn(CHAT), ["🟢 good"]);
	assert.ok(t.logs.some((line) => line.includes("answer_check_rewrite") && line.includes("color")));
});
