import assert from "node:assert/strict";
import { chmod, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { type FauxResponseFactory, fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import { type ConversationId, InboxDoc } from "@earendil-works/pi-durable";
import { USAGE_FILE } from "../../src/agent/request-usage.ts";
import { ChatMap } from "../../src/channel/docs.ts";
import { LaneMap } from "../../src/lanes/docs.ts";
import { FakeBotApi } from "../fixtures/fake-bot-api.ts";
import { CHAT, newFaux, startTestAgent, TOKEN, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { gate, lastUserText, toolCall } from "../helpers/faux-steps.ts";
import { TEST_SOURCES } from "../helpers/lane-sources.ts";
import { callbackUpdate, textUpdate } from "../helpers/updates.ts";

const LANE_TOKEN = `987654:${"b".repeat(35)}`;
const CARD = "Staff · recent actions\n\n";
const BUTTONS = '<tg-button-row><tg-button type="callback_data" data="select">Выбрать</tg-button></tg-button-row>';

function scriptedNote(input: string, messages: readonly Message[], repeats: number) {
	if (!input.includes("Задача")) return undefined;
	const turn = messages.slice(messages.findLastIndex((message) => message.role === "user"));
	const toolResults = turn.filter((message) => message.role === "toolResult").length;
	if (toolResults >= repeats) return undefined;
	const text = input.includes("возврат") ? "Вернул работу на доработку." : "Передал задачу на починку.";
	return toolCall("bot_note", { text: toolResults === 0 ? text : "Повторная строка по той же работе." });
}

function modelStep(requests: string[], noteCalls: number, machine?: ReturnType<typeof gate>): FauxResponseFactory {
	return async (request) => {
		const input = lastUserText(request.messages);
		requests.push(input);
		if (input.startsWith("[host-watch ·")) {
			const note = scriptedNote(input, request.messages, noteCalls);
			if (note !== undefined) return note;
			await machine?.promise;
		}
		return fauxAssistantMessage(`Ответ: ${input}\n\n${BUTTONS}`);
	};
}

async function setup(
	t: TestContext,
	enabled = true,
	machine?: ReturnType<typeof gate>,
	options: { activity?: boolean; owner?: number; note?: boolean; repeatNote?: boolean; allowSh?: boolean } = {},
) {
	const { dir, cleanup } = await tempDir("lane-bot-");
	const api = new FakeBotApi();
	const apiRoot = await api.start();
	const shWorkdir = join(dir, "sh");
	const allowPath = join(dir, "lanes.json");
	const tokenPath = join(dir, "staff.token");
	await mkdir(shWorkdir);
	await writeFile(tokenPath, LANE_TOKEN, { mode: 0o600 });
	await writeFile(join(dir, "producer.token"), "local-fake-producer", { mode: 0o600 });
	const configure = (flag: boolean | undefined, tokenFile = "staff.token") =>
		writeFile(
			allowPath,
			JSON.stringify({
				sources: TEST_SOURCES,
				allow: options.allowSh === false ? [] : ["infra.*"],
				producers: { "host-watch": { tokenFile: "producer.token" } },
				...(flag === undefined ? {} : { bots: { sh: { enabled: flag, tokenFile, activity: options.activity } } }),
			}),
		);
	await configure(enabled);
	const requests: string[] = [];
	const faux = newFaux();
	const noteCalls = options.note ? (options.repeatNote ? 2 : 1) : 0;
	faux.setResponses(Array.from({ length: 24 }, () => modelStep(requests, noteCalls, machine)));
	const main = new FakeTelegram();
	let active: Awaited<ReturnType<typeof startTestAgent>> | undefined;
	const close = async () => {
		const current = active;
		active = undefined;
		await current?.agent.laneBot?.stop();
		await current?.agent.lanes?.stop();
		await current?.close();
	};
	const open = async () => {
		active = await startTestAgent({
			dir,
			faux,
			port: main,
			config: {
				TELEGRAM_API_ROOT: apiRoot,
				TELEGRAM_RICH: "auto",
				TELEGRAM_ALLOWED_USER_IDS: String(options.owner ?? CHAT),
			},
			deps: { pluginEnv: { PI_LANES: "1", PI_LANES_SH_WORKDIR: shWorkdir, PI_LANES_ALLOW: allowPath } },
		});
		await active.agent.lanes?.start();
		active.agent.laneBot?.start();
		return active;
	};
	t.after(async () => {
		try {
			await close();
		} finally {
			await api.stop();
			await cleanup();
		}
	});
	return { api, main, open, close, configure, requests, dir, tokenPath };
}

const until = (condition: () => boolean | Promise<boolean>, what: string) =>
	waitFor(condition, { what, timeoutMs: 4500 });

test("staff bot admits reply threads on ordinary messages and buttons", async (t) => {
	const { api, open, requests } = await setup(t);
	const { agent } = await open();
	const reply = textUpdate(CHAT, 1, "quoted");
	assert.ok(reply.message);
	reply.message.message_thread_id = 42;
	api.enqueue(reply);
	await until(() => api.confirmed > reply.update_id, "reply processed");
	assert.ok((await agent.harness.snapshot(LaneMap, BG))?.sh);
	const sent = await waitFor(() => [...api.messages.values()][0]);
	const tap = callbackUpdate(CHAT, sent.id, "select");
	assert.ok(tap.callback_query?.message);
	Object.assign(tap.callback_query.message, { message_thread_id: 42 });
	api.enqueue(tap);
	await until(() => requests.length === 2, "callback admitted");
	assert.equal(requests[0], "quoted");
	assert.match(requests[1] ?? "", /^select\b/);
});

test("staff bot acknowledges inaccessible and topic taps without admitting them or topic messages", async (t) => {
	const { api, open, requests, main } = await setup(t);
	const { agent } = await open();
	const lost = callbackUpdate(CHAT, 40, "unknown", { queryId: "lost" });
	assert.ok(lost.callback_query?.message);
	lost.callback_query.message = { message_id: 40, date: 0, chat: lost.callback_query.message.chat };
	api.enqueue(lost);
	api.enqueue(textUpdate(CHAT, 41, "private topic", { threadId: 11 }));
	const tap = callbackUpdate(CHAT, 42, "topic", { queryId: "topic", threadId: 11 });
	api.enqueue(tap);
	await until(() => api.confirmed > tap.update_id, "skipped updates committed");
	assert.equal(api.count("answerCallbackQuery"), 2);
	assert.equal((await agent.harness.snapshot(LaneMap, BG))?.sh, undefined);
	assert.deepEqual(requests, []);
	assert.deepEqual(api.textsIn(CHAT), []);
	assert.deepEqual(main.textsIn(CHAT), []);
	const next = textUpdate(CHAT, 43, "ordinary");
	api.enqueue(next);
	await until(() => api.textsIn(CHAT).some((text) => text.includes("ordinary")), "normal staff reply");
	assert.deepEqual(requests, ["ordinary"]);
});

test("machine lanes never select a private topic, even if it was the first contact", async (t) => {
	const { main, open } = await setup(t);
	const { agent } = await open();
	const lanes = agent.lanes;
	assert.ok(lanes);
	await agent.channel.handleUpdate(textUpdate(CHAT, 1, "topic", { threadId: 8 }));
	await until(() => main.created(CHAT).some((m) => m.threadId === 8), "topic reply");
	await assert.rejects(
		agent.harness.commit((tx) => lanes.piConversation(tx), BG),
		/no conversation/,
	);
	await assert.rejects(lanes.shConversation(BG), /no conversation/);
	await agent.channel.handleUpdate(textUpdate(CHAT, 2, "ordinary"));
	await until(() => main.created(CHAT).some((m) => m.replyTo === 2), "main reply");
	await agent.harness.commit((tx) => lanes.admitToPi(tx, "machine", "machine input"), BG);
	const reply = await waitFor(() => main.created(CHAT).find((m) => m.text.includes("machine input")));
	assert.equal(reply.threadId, undefined);
});

test("owner update reaches sh, replies through the lane Bot API and persists dedup across restart", async (t) => {
	const { api, main, open, close, requests, dir } = await setup(t);
	const first = await open();
	const { harness } = first.agent;
	const other = textUpdate(CHAT + 1, 10, "чужой");
	const group = textUpdate(CHAT, 11, "группа", { chatType: "group" });
	const owner = textUpdate(CHAT, 12, "Message to the staff bot");
	api.enqueue(other);
	api.enqueue(group);
	api.enqueue(owner);
	await until(
		() => api.textsIn(CHAT).some((text) => text.includes("Message to the staff bot")),
		"owner answer from lane bot",
	);
	const sent = [...api.messages.values()][0];
	assert.equal(sent?.replyTo, 12);
	assert.ok(api.calls.some((call) => call.method === "sendRichMessage"));
	const sh = (await harness.snapshot(LaneMap, BG))?.sh;
	assert.ok(sh);
	assert.equal((await harness.snapshot(ChatMap, BG))?.chats[String(CHAT)], undefined);
	const lane = await harness.conversation(sh as ConversationId, BG);
	assert.ok(lane);
	const history = await lane.context(BG);
	assert.match(JSON.stringify(history), /Message to the staff bot/);
	assert.deepEqual(requests, ["Message to the staff bot"]);

	await until(() => api.confirmed > owner.update_id, "first bot offset");
	await close();
	const restartCall = api.calls.length;
	api.redeliver({ ...textUpdate(CHAT, 123, "Повтор"), update_id: owner.update_id });
	const restarted = await open();
	const tap = callbackUpdate(CHAT, sent.id, "select");
	api.enqueue(tap);
	api.redeliver(tap);
	await until(() => api.confirmed > tap.update_id, "callback committed on restarted lane");
	await until(() => api.textsIn(CHAT).some((text) => text.includes("Ответ: select")), "callback answer from lane bot");
	const firstPoll = api.calls.slice(restartCall).find((call) => call.method === "getUpdates");
	assert.equal(firstPoll?.body.offset, owner.update_id + 1);
	assert.equal(api.count("answerCallbackQuery"), 1);
	assert.equal(requests.length, 2);
	assert.match(requests[1] ?? "", /^select\b/);
	assert.match(api.messages.get(sent.id)?.text ?? "", /✅ Выбрать/);
	assert.equal((await restarted.agent.harness.snapshot(LaneMap, BG))?.sh, sh);
	assert.deepEqual(main.textsIn(CHAT), []);
	assert.deepEqual((await readdir(join(dir, "data"))).filter((name) => name.endsWith(".sqlite")).sort(), [
		"durable.sqlite",
		USAGE_FILE,
	]);
});

test("an owner update queued during a machine run gets its own reply, with the machine reply suppressed", async (t) => {
	const machine = gate();
	const { api, main, open, requests } = await setup(t, true, machine);
	const { agent } = await open();
	try {
		await agent.channel.handleUpdate(textUpdate(CHAT, 19, "Готовность pi"));
		await until(() => main.textsIn(CHAT).some((text) => text.includes("Готовность pi")), "main bot ready");
		await agent.lanes?.admit({
			src: "host-watch",
			cls: "infra.host_down",
			id: "held",
			text: "Тихий ход",
			token: "local-fake-producer",
		});
		await until(() => requests.some((input) => input.includes("Тихий ход")), "machine run started");
		const owner = textUpdate(CHAT, 20, "Мой следующий ход");
		api.enqueue(owner);
		await until(() => api.confirmed > owner.update_id, "owner input durably queued");
		assert.deepEqual(requests.slice(1), ["[host-watch · infra.host_down · held]\nТихий ход"]);
		assert.deepEqual(api.textsIn(CHAT), []);
		machine.open();
		await until(() => api.textsIn(CHAT).some((text) => text.includes("Мой следующий ход")), "dedicated owner reply");
		assert.equal(api.messages.size, 1);
		assert.equal(requests.at(-1), "Мой следующий ход");
	} finally {
		machine.open();
	}
});

test("machine input stays quiet, primary Telegram still replies and accepts its own button", async (t) => {
	const { api, main, open, requests } = await setup(t);
	const { agent } = await open();
	await agent.channel.handleUpdate(textUpdate(CHAT, 20, "Сообщение pi"));
	await until(() => main.textsIn(CHAT).some((text) => text.includes("Сообщение pi")), "main bot reply");
	const pi = (await agent.harness.snapshot(ChatMap, BG))?.chats[String(CHAT)];
	assert.ok(pi);
	const machine = await agent.lanes?.admit({
		src: "host-watch",
		cls: "infra.host_down",
		id: "probe",
		text: "Машинный вход",
		token: "local-fake-producer",
	});
	assert.deepEqual(machine, { status: "admitted", lane: "sh" });
	const sh = (await agent.harness.snapshot(LaneMap, BG))?.sh;
	assert.ok(sh && sh !== pi);
	const lane = await agent.harness.conversation(sh as ConversationId, BG);
	assert.ok(lane);
	await until(
		async () => JSON.stringify(await lane.context(BG)).includes("Ответ: [host-watch"),
		"machine turn settled",
	);
	assert.ok(requests.some((input) => input.includes("[host-watch · infra.host_down · probe]")));
	assert.deepEqual(api.textsIn(CHAT), []);
	assert.ok(main.textsIn(CHAT).every((text) => !text.includes("Машинный вход")));
	await agent.channel.handleUpdate(callbackUpdate(CHAT, 400, "pi-choice"));
	await until(() => main.textsIn(CHAT).some((text) => text.includes("Ответ: pi-choice")), "pi callback reply");
	assert.equal((await agent.harness.snapshot(ChatMap, BG))?.chats[String(CHAT)], pi);
});

test("disabled lane bot does not read its token or contact Telegram, while pi still replies", async (t) => {
	const { api, main, open, configure } = await setup(t, false);
	await configure(false, "missing.token");
	api.enqueue(textUpdate(CHAT, 31, "Only for the staff bot"));
	const { agent } = await open();
	await agent.channel.handleUpdate(textUpdate(CHAT, 32, "Основной бот"));
	await until(() => main.textsIn(CHAT).some((text) => text.includes("Основной бот")), "main bot reply");
	assert.deepEqual(api.calls, []);
	assert.equal(agent.laneBot, undefined);
});

test("lane bot is off by default when lanes.json has no bots entry", async (t) => {
	const { api, open, configure } = await setup(t);
	await configure(undefined);
	const { agent } = await open();
	assert.equal(agent.laneBot, undefined);
	assert.deepEqual(api.calls, []);
});

test("lane polling conflict backs off and recovers while pi keeps running", async (t) => {
	const { api, main, open } = await setup(t);
	api.failGetUpdates = 409;
	const { agent, logs, fatal } = await open();
	await until(
		() => logs.some((line) => line.includes("lane_bot_polling_conflict") && line.includes("409")),
		"409 in journal",
	);
	await agent.channel.handleUpdate(textUpdate(CHAT, 41, "pi работает"));
	await until(() => main.textsIn(CHAT).some((text) => text.includes("pi работает")), "pi reply during lane conflict");
	assert.deepEqual(fatal, []);
	assert.ok(logs.every((line) => !line.includes(LANE_TOKEN)));
	api.failGetUpdates = undefined;
	const owner = textUpdate(CHAT, 42, "Staff is back");
	api.enqueue(owner);
	await waitFor(() => api.confirmed > owner.update_id, { what: "409 recovery", timeoutMs: 9000 });
	await until(() => api.textsIn(CHAT).some((text) => text.includes("Staff is back")), "reply after conflict");
});

test("enabled lane bot rejects a loose or reused token without printing it", async (t) => {
	const { open, tokenPath } = await setup(t);
	await chmod(tokenPath, 0o644);
	await assert.rejects(open, /0600/);
	await writeFile(tokenPath, TOKEN);
	await chmod(tokenPath, 0o600);
	await assert.rejects(open, (error: Error) => /main bot/.test(error.message) && !error.message.includes(TOKEN));
});

test("a real-shape private update is admitted and logged before confirming its offset", async (t) => {
	const ownerId = 7_123_456_789;
	const { api, open, requests } = await setup(t, true, undefined, { owner: ownerId });
	const { logs } = await open();
	const update = {
		update_id: 812_345_678,
		message: {
			message_id: 1234,
			date: 1796350306,
			from: { id: ownerId, is_bot: false, first_name: "Owner", language_code: "ru" },
			chat: { id: ownerId, type: "private" as const, first_name: "Owner" },
			text: "Private message to the staff bot",
		},
	};
	api.enqueue(update);
	await until(() => api.confirmed === update.update_id + 1, "committed owner offset");
	await until(() => api.textsIn(ownerId).some((line) => line.includes(update.message.text)), "owner answer");
	assert.deepEqual(requests, [update.message.text]);
	assert.ok(logs.some((line) => line.includes("lane_bot_message_admitted") && line.includes("update_id=812345678")));
	assert.ok(logs.every((line) => !line.includes(update.message.text) && !line.includes(LANE_TOKEN)));
});

test("activity works without polling, only after the turn settles, and deduplicates a machine replay", async (t) => {
	const machine = gate();
	const { api, main, open, close, requests, dir } = await setup(t, false, machine, {
		activity: true,
		note: true,
		repeatNote: true,
	});
	const { agent } = await open();
	const input = {
		src: "host-watch",
		cls: "infra.host_down",
		id: "activity",
		text: "Задача на починку",
		token: "local-fake-producer",
	};
	try {
		await agent.channel.handleUpdate(textUpdate(CHAT, 55, "Готовность pi"));
		await until(() => main.textsIn(CHAT).some((text) => text.includes("Готовность pi")), "main chat created");
		requests.length = 0;
		assert.deepEqual(await agent.lanes?.admit({ ...input, expectedLane: "sh" }), { status: "admitted", lane: "sh" });
		await until(() => requests.length === 3, "agent called bot_note and is finishing the turn");
		assert.equal(api.count("sendMessage"), 0);
		machine.open();
		await until(() => api.count("sendMessage") === 1, "one activity note after the machine turn");
		assert.deepEqual(api.textsIn(CHAT), [`${CARD}Передал задачу на починку.`]);
		assert.equal(api.count("getUpdates"), 0);
		await close();
		const previous = process.env.PDT_W776_PREVIOUS;
		if (previous) {
			const old = (await import(join(previous, "test/helpers/agent.ts"))) as typeof import("../helpers/agent.ts");
			const faux = old.newFaux();
			faux.setResponses([fauxAssistantMessage("Ответ после возврата пакета")]);
			const rolledBack = await old.startTestAgent({
				dir,
				faux,
				port: main,
				deps: {
					pluginEnv: {
						PI_LANES: "1",
						PI_LANES_SH_WORKDIR: join(dir, "sh"),
						PI_LANES_ALLOW: join(dir, "lanes.json"),
					},
				},
			});
			try {
				await rolledBack.agent.lanes?.start();
				assert.deepEqual(await rolledBack.agent.lanes?.admit(input), { status: "known", lane: "sh" });
				await rolledBack.agent.channel.handleUpdate(textUpdate(CHAT, 58, "Открывается ли прежний пакет?"));
				await until(() => main.textsIn(CHAT).includes("Ответ после возврата пакета"), "previous package replied");
				assert.deepEqual(rolledBack.fatal, []);
				t.diagnostic("W776: previous package reopened the same database, kept the Sh key and answered pi");
			} finally {
				await rolledBack.agent.lanes?.stop();
				await rolledBack.close();
			}
		}
		const restarted = await open();
		assert.deepEqual(await restarted.agent.lanes?.admit({ ...input, expectedLane: "sh" }), {
			status: "known",
			lane: "sh",
		});
		assert.equal(api.count("sendMessage"), 1);
	} finally {
		machine.open();
	}
});

test("settled machine notes are coalesced after restart and a 429 is retried", async (t) => {
	const { api, main, open, close, requests } = await setup(t, false, undefined, { activity: true, note: true });
	const { agent } = await open();
	await agent.channel.handleUpdate(textUpdate(CHAT, 56, "Готовность pi"));
	await until(() => main.textsIn(CHAT).length > 0, "main chat created");
	const input = { src: "host-watch", cls: "infra.host_down", token: "local-fake-producer" };
	await agent.lanes?.admit({ ...input, id: "patch", text: "Задача на починку" });
	await agent.lanes?.admit({ ...input, id: "return", text: "Задача на возврат" });
	await agent.lanes?.admit({ ...input, id: "check", text: "Только проверка" });
	await until(() => requests.some((line) => line.includes("Только проверка")), "all notes recorded");
	assert.equal(api.count("sendMessage"), 0);
	await close();
	api.sendFaults.push(429);
	const { logs } = await open();
	await until(() => api.textsIn(CHAT).length === 1, "coalesced note delivered after retry");
	assert.equal(api.count("sendMessage"), 2);
	assert.equal(api.count("getUpdates"), 0);
	assert.deepEqual(api.textsIn(CHAT), [`${CARD}Передал задачу на починку.\nВернул работу на доработку.`]);
	assert.ok(logs.some((line) => line.includes("lane_activity_retry") && line.includes("code=429")));
});

test("a lost Telegram receipt is logged and does not send the same note twice", async (t) => {
	const { api, main, open, close } = await setup(t, false, undefined, { activity: true, note: true });
	const { agent, logs } = await open();
	await agent.channel.handleUpdate(textUpdate(CHAT, 57, "Готовность pi"));
	await until(() => main.textsIn(CHAT).length > 0, "main chat created");
	api.sendFaults.push("lost_receipt");
	const input = {
		src: "host-watch",
		cls: "infra.host_down",
		id: "lost-receipt",
		text: "Задача на починку",
		token: "local-fake-producer",
	};
	await agent.lanes?.admit(input);
	await waitFor(
		() => logs.some((line) => line.includes("lane_activity_delivery_failed") && line.includes("no_delivery_receipt")),
		{ what: "unknown delivery logged", timeoutMs: 10_000 },
	);
	await until(
		async () => !(await agent.harness.inspect(BG)).tasks.some((task) => task.record.kind === "tg.lane-activity"),
		"activity worker settled",
	);
	await close();
	const restart = await open();
	assert.deepEqual(await restart.agent.lanes?.admit(input), { status: "known", lane: "sh" });
	await restart.agent.lanes?.admit({ ...input, id: "after-lost-receipt", text: "Задача на возврат" });
	await until(() => restart.logs.some((line) => line.includes("card_creation_unconfirmed")), "no blind resend");
	assert.equal(api.count("sendMessage"), 1);
	assert.deepEqual(api.textsIn(CHAT), [`${CARD}Передал задачу на починку.`]);
	assert.deepEqual(restart.fatal, []);
});

test("T2003 creates a silent activity card and edits the same message after restart", async (t) => {
	const { api, main, open, close } = await setup(t, false, undefined, { activity: true, note: true });
	const { agent } = await open();
	await agent.channel.handleUpdate(textUpdate(CHAT, 59, "Готовность pi"));
	await until(() => main.textsIn(CHAT).length > 0, "main chat created");
	const input = { src: "host-watch", cls: "infra.host_down", token: "local-fake-producer" };
	await agent.lanes?.admit({ ...input, id: "card-first", text: "Задача на починку" });
	await until(() => api.textsIn(CHAT).length === 1, "card created");
	const id = [...api.messages.keys()][0];
	assert.ok(id !== undefined);
	const send = api.calls.find((call) => call.method === "sendMessage");
	assert.equal(send?.body.disable_notification, true);
	await close();
	const restarted = await open();
	await restarted.agent.lanes?.admit({ ...input, id: "card-second", text: "Задача на возврат" });
	const text = `${CARD}Передал задачу на починку.\nВернул работу на доработку.`;
	await until(() => api.messages.get(id)?.text === text, "same card edited after restart");
	assert.equal(api.count("sendMessage"), 1);
	assert.equal(api.count("editMessageText"), 1);
	t.diagnostic(JSON.stringify({ message_id: id, sends: 1, edits: 1, silent: true, text }));
	// A definitively missing card has no external effect left to duplicate.
	api.messages.delete(id);
	await restarted.agent.lanes?.admit({ ...input, id: "card-third", text: "Задача на починку" });
	await until(() => api.textsIn(CHAT).length === 1, "deleted card recreated");
	assert.equal(api.count("sendMessage"), 2);
	assert.equal(api.messages.has(id), false);
});

test("T2003 owner gets the next turn ahead of queued service follow-ups", async (t) => {
	const running = gate();
	const { main, open, requests } = await setup(t, false, running, { allowSh: false });
	try {
		const { agent } = await open();
		await agent.channel.handleUpdate(textUpdate(CHAT, 65, "Готовность pi"));
		await until(() => main.textsIn(CHAT).some((text) => text.includes("Готовность pi")), "main chat created");
		const id = (await agent.harness.snapshot(ChatMap, BG))?.chats[String(CHAT)] as ConversationId;
		const input = { src: "host-watch", cls: "infra.host_down", token: "local-fake-producer" };
		for (const job of ["служебный активный", "служебный в очереди первый", "служебный в очереди второй"]) {
			await agent.lanes?.admit({ ...input, id: job.split(" ").at(-1) ?? job, text: job, expectedLane: "pi" });
		}
		await until(
			async () => (await agent.harness.snapshot(InboxDoc, id, BG))?.items.length === 2,
			"two service items queued",
		);
		const sentAt = performance.now();
		await agent.channel.handleUpdate(textUpdate(CHAT, 66, "Вопрос владельца"));
		await until(
			async () => (await agent.harness.snapshot(InboxDoc, id, BG))?.items.length === 3,
			"owner and service queued",
		);
		const releasedAt = performance.now();
		running.open();
		await until(
			() => main.created(CHAT).some((message) => message.replyTo === 66 && message.text.includes("Вопрос владельца")),
			"owner answered",
		);
		const replyAt = performance.now();
		await until(() => requests.length === 5, "service follow-ups still run");
		const order = requests.slice(1).map((line) => line.split("\n").at(-1));
		t.diagnostic(
			JSON.stringify({
				queued_service: 2,
				order,
				owner_ms: Math.round(replyAt - sentAt),
				after_active_ms: Math.round(replyAt - releasedAt),
			}),
		);
		assert.deepEqual(order, [
			"служебный активный",
			"Вопрос владельца",
			"служебный в очереди первый",
			"служебный в очереди второй",
		]);
	} finally {
		running.open();
	}
});
