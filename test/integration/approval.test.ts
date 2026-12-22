import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { type FauxProviderHandle, type FauxResponseFactory, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { ApprovalPending, approvalData } from "../../src/channel/approval.ts";
import { ChatMap } from "../../src/channel/docs.ts";
import { CHAT, newFaux, startTestAgent, type TestAgent, tempDir } from "../helpers/agent.ts";
import { sleep, waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { lastToolResult, lastUserText, textOf, toolCall } from "../helpers/faux-steps.ts";
import { callbackUpdate, textUpdate } from "../helpers/updates.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(faux: FauxProviderHandle, config: Record<string, string> = {}, now?: () => number) {
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: { PI_PLUGINS: "approval", TELEGRAM_RICH: "auto", ...config },
		deps: { pluginEnv: config, ...(now === undefined ? {} : { now }) },
	});
	cleanups.push(cleanup, () => t.close());
	return { t, port };
}

/** The model asks for approval, then reports the tool's result as its answer. */
function gateThenEcho(seen: string[]): (FauxResponseFactory | ReturnType<typeof fauxAssistantMessage>)[] {
	const echo: FauxResponseFactory = (context) => {
		const result = lastToolResult(context.messages);
		const text = result === undefined ? "no result" : textOf(result);
		seen.push(text);
		return fauxAssistantMessage(`gate: ${text}`);
	};
	return [
		toolCall("ask_approval", { question: "Delete the build folder?", approve_label: "Delete" }),
		echo,
		echo,
		echo,
	];
}

async function question(t: TestAgent, port: FakeTelegram, key = String(CHAT)) {
	const asked = await waitFor(() => port.created(CHAT).find((m) => m.text.includes("Delete the build folder?")), {
		what: "the question",
	});
	const id = await waitFor(async () => (await t.agent.harness.snapshot(ChatMap, BG))?.chats[key]);
	const pending = await waitFor(async () => {
		const items = (await t.agent.harness.snapshot(ApprovalPending, id as never, BG))?.items ?? {};
		const [taskId, item] = Object.entries(items)[0] ?? [];
		return item?.messageId === undefined ? undefined : { taskId: Number(taskId), item };
	});
	return { asked, ...pending, conversationId: id as number };
}

test("topic approval: inaccessible and foreign-topic taps cannot decide a gate", async () => {
	const faux = newFaux();
	const seen: string[] = [];
	faux.setResponses(gateThenEcho(seen));
	const { t, port } = await setup(faux);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "clean up", { threadId: 11 }));
	const { asked, taskId } = await question(t, port, `${CHAT}:11`);
	assert.equal(asked.threadId, 11);
	const yes = approvalData(taskId as never, true);
	const lost = callbackUpdate(CHAT, asked.id, yes, { queryId: "lost" });
	assert.ok(lost.callback_query?.message);
	lost.callback_query.message = { chat: lost.callback_query.message.chat, date: 0, message_id: asked.id };
	await t.agent.channel.handleUpdate(lost);
	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, asked.id, yes, { threadId: 12, queryId: "other" }));
	assert.deepEqual(port.answeredQueries, ["lost", "other"]);
	await t.agent.channel.handleUpdate(
		callbackUpdate(CHAT, asked.id, approvalData(taskId as never, false), { threadId: 11 }),
	);
	const result = await waitFor(() => port.created(CHAT).find((m) => m.text.startsWith("gate:")));
	assert.match(result.text, /^gate: denied/);
	assert.equal(result.threadId, 11);
});

for (const allow of [true, false]) {
	test(`T-approval-${allow ? "approve" : "deny"}: a tap wakes the parked call with the decision`, async () => {
		const faux = newFaux();
		const seen: string[] = [];
		faux.setResponses(gateThenEcho(seen));
		const { t, port } = await setup(faux);
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "clean up"));
		const { asked, taskId, conversationId } = await question(t, port);
		assert.equal(asked.rich, true);
		assert.match(asked.text, /<tg-button type="callback_data" data="tg-approval:\d+:yes">Delete<\/tg-button>/);
		const task = await t.agent.harness.getTask(taskId as never, BG);
		assert.equal(task?.state.status, "sleeping", "the call holds no invocation while it waits");

		await t.agent.channel.handleUpdate(callbackUpdate(CHAT, asked.id, approvalData(taskId as never, allow)));
		await waitFor(() => seen.length === 1, { what: "the tool result" });
		assert.match(seen[0] ?? "", allow ? /^approved: the owner tapped «Delete»/ : /^denied: the owner tapped «Deny»/);
		await waitFor(() => port.textsIn(CHAT).some((text) => text.startsWith("gate: ")));
		const edited = port.created(CHAT).find((m) => m.id === asked.id)?.text ?? "";
		assert.match(edited, allow ? /✅ Delete/ : /❌ Deny/);
		assert.doesNotMatch(edited, /tg-button/, "the buttons are gone");
		assert.deepEqual((await t.agent.harness.snapshot(ApprovalPending, conversationId as never, BG))?.items, {});
	});
}

test("T-approval-typed: a typed message answers the gate with its text, and is still answered itself", async () => {
	const faux = newFaux();
	const seen: string[] = [];
	const users: string[] = [];
	const echo: FauxResponseFactory = (context) => {
		const result = lastToolResult(context.messages);
		seen.push(result === undefined ? "no result" : textOf(result));
		users.push(lastUserText(context.messages));
		return fauxAssistantMessage("done after the gate");
	};
	faux.setResponses([toolCall("ask_approval", { question: "Delete the build folder?" }), echo, echo]);
	const { t, port } = await setup(faux);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "clean up"));
	await question(t, port);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "yes, but keep the logs"));
	await waitFor(() => seen.length === 1, { what: "the tool result" });
	assert.equal(
		seen[0],
		"no tap: the owner wrote instead: «yes, but keep the logs». Take the step only if this clearly approves it.",
	);
	// The message itself joins the run after the gate (steered at the tool boundary): the model reads it too.
	assert.equal(users[0], "yes, but keep the logs");
	await waitFor(() => port.textsIn(CHAT).includes("done after the gate"), { what: "the answer" });
});

test("T-approval-expired: without an answer the gate reports expired after PI_APPROVAL_TIMEOUT_MINUTES", async () => {
	const faux = newFaux();
	const seen: string[] = [];
	faux.setResponses(gateThenEcho(seen));
	let clock = Date.now();
	const { t, port } = await setup(faux, { PI_APPROVAL_TIMEOUT_MINUTES: "5" }, () => clock);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "clean up"));
	const { asked } = await question(t, port);
	await sleep(50);
	assert.equal(seen.length, 0);
	clock += 5 * 60_000 + 1;
	t.agent.harness.resume();
	await waitFor(() => seen.length === 1, { what: "expiry" });
	assert.match(seen[0] ?? "", /^expired: no answer within 5 minutes/);
	await waitFor(() => /no answer in time/.test(port.created(CHAT).find((m) => m.id === asked.id)?.text ?? ""));
});

test("T-approval-stop: /stop while the gate waits cancels it and marks the question", async () => {
	const faux = newFaux();
	const seen: string[] = [];
	faux.setResponses(gateThenEcho(seen));
	const { t, port } = await setup(faux);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "clean up"));
	const { asked, conversationId } = await question(t, port);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/stop"));
	await waitFor(() => /⏹ stopped/.test(port.created(CHAT).find((m) => m.id === asked.id)?.text ?? ""), {
		what: "question marked stopped",
	});
	assert.deepEqual((await t.agent.harness.snapshot(ApprovalPending, conversationId as never, BG))?.items, {});
	assert.equal(seen.length, 0);
});

test("T-approval-foreign: a gate button of another chat's task is ignored", async () => {
	const faux = newFaux();
	const seen: string[] = [];
	faux.setResponses(gateThenEcho(seen));
	const { t, port } = await setup(faux);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "clean up"));
	const { asked, taskId } = await question(t, port);
	await t.agent.channel.handleUpdate(callbackUpdate(CHAT, asked.id, approvalData((taskId + 1000) as never, true)));
	await sleep(100);
	assert.equal(seen.length, 0, "an unknown task id does not wake anything");
	assert.equal((await t.agent.harness.getTask(taskId as never, BG))?.state.status, "sleeping");
});
