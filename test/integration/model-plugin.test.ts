import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { type FauxProviderHandle, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ChatMap } from "../../src/channel/docs.ts";
import { CHAT, newFaux, startTestAgent, type TestAgent, tempDir } from "../helpers/agent.ts";
import { sleep, waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { lastUserText, observe } from "../helpers/faux-steps.ts";
import { callbackUpdate, textUpdate } from "../helpers/updates.ts";

const CHOICES = "Fast=faux/faux-2,Thinker=faux/faux-thinker@low,Denied=denied/faux-2";
const MODEL_CONFIG = {
	PI_PLUGINS: "model",
	TELEGRAM_RICH: "auto",
	PI_FALLBACK_MODELS: "faux/faux-1",
};
const PLUGIN_ENV = { PI_MODEL_CHOICES: CHOICES };

function multiFaux(): FauxProviderHandle {
	return newFaux({
		models: [{ id: "faux-1" }, { id: "faux-2" }, { id: "faux-thinker", reasoning: true }],
	});
}

async function setup(
	faux: FauxProviderHandle,
	options: { rich?: boolean; fallback?: boolean; dir?: string; port?: FakeTelegram; choices?: string } = {},
) {
	const dir = options.dir ?? (await tempDir()).dir;
	const port = options.port ?? new FakeTelegram();
	const config = { ...MODEL_CONFIG };
	if (options.rich === false) config.TELEGRAM_RICH = "never";
	if (options.fallback === false) delete (config as { PI_FALLBACK_MODELS?: string }).PI_FALLBACK_MODELS;
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config,
		deps: { pluginEnv: { PI_MODEL_CHOICES: options.choices ?? CHOICES } },
	});
	return { t, dir, port };
}

function modelCapturing(faux: FauxProviderHandle, answers: string[], calls: string[]): void {
	faux.setResponses(
		answers.map((answer) => (_context, _options, _state, model) => {
			calls.push(model.id);
			return fauxAssistantMessage(answer);
		}),
	);
}

async function agentModel(t: TestAgent): Promise<string> {
	const id = (await t.agent.harness.snapshot(ChatMap, BG))?.chats[String(CHAT)];
	const conversation = await t.agent.harness.conversation(id as never, BG);
	const agent = await conversation?.agent(BG);
	return `${agent?.model?.provider}/${agent?.model?.modelId}@${agent?.thinkingLevel}`;
}

test("model plugin: /model shows buttons, a tap switches the chat, and topic replies stay in the topic", async () => {
	const faux = multiFaux();
	const calls: string[] = [];
	modelCapturing(faux, ["switched answer"], calls);
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const { t } = await setup(faux, { dir, port });
	try {
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/model", { threadId: 77 }));
		const menu = await waitFor(() => port.created(CHAT).find((m) => m.text.includes("Choose a model")), {
			what: "model menu",
		});
		assert.equal(menu.threadId, 77);
		assert.equal(menu.rich, true);
		assert.match(menu.text, /<tg-button type="disabled" style="success">✅ Default<\/tg-button>/);
		assert.match(menu.text, /Denied — unknown model/);
		const data = /data="(\/model 0:[a-f0-9]{8})"/.exec(menu.text)?.[1];
		assert.ok(data, "compact indexed callback data");
		assert.ok(Buffer.byteLength(data) <= 64);
		assert.ok(port.commands.some((command) => command.command === "model"));

		const tap = callbackUpdate(CHAT, menu.id, data, { queryId: "choose-fast", threadId: 77 });
		await t.agent.channel.handleUpdate(tap);
		const confirmation = await waitFor(
			() => port.created(CHAT).find((m) => m.text.includes("This chat now uses Fast")),
			{ what: "switch confirmation" },
		);
		assert.equal(confirmation.threadId, 77);
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "work", { threadId: 77 }));
		await waitFor(() => port.textsIn(CHAT).includes("switched answer"), { what: "answer" });
		assert.deepEqual(calls, ["faux-2"]);
	} finally {
		await t.close();
		await cleanup();
	}
});

test("model plugin: a redelivered tap runs once, /new and restart keep the choice, default restores configuration", async () => {
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const firstFaux = multiFaux();
	const firstCalls: string[] = [];
	modelCapturing(firstFaux, ["after restart is not needed"], firstCalls);
	const first = await setup(firstFaux, { dir, port, fallback: false });
	try {
		await first.t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/model Fast"));
		await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("This chat now uses Fast")), {
			what: "selected",
		});
		assert.equal(await agentModel(first.t), "faux/faux-2@off");
		await first.t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/new"));
		await waitFor(() => port.textsIn(CHAT).includes("New context. Old history is kept."), { what: "new reply" });
		assert.equal(await agentModel(first.t), "faux/faux-2@off", "/new keeps the choice");
	} finally {
		await first.t.close();
	}

	const secondFaux = multiFaux();
	const calls: string[] = [];
	modelCapturing(secondFaux, ["still fast", "default again"], calls);
	const second = await setup(secondFaux, { dir, port, fallback: false });
	try {
		assert.equal(await agentModel(second.t), "faux/faux-2@off", "restart keeps the choice");
		await second.t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "work"));
		await waitFor(() => port.textsIn(CHAT).includes("still fast"), { what: "first answer" });
		await second.t.agent.channel.handleUpdate(textUpdate(CHAT, 4, "/model default"));
		await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("configured default")), {
			what: "default confirmation",
		});
		assert.equal(await agentModel(second.t), "faux/faux-1@off");
		await second.t.agent.channel.handleUpdate(textUpdate(CHAT, 5, "again"));
		await waitFor(() => port.textsIn(CHAT).includes("default again"), { what: "second answer" });
		assert.deepEqual(calls, ["faux-2", "faux-1"]);
	} finally {
		await second.t.close();
	}

	const third = await setup(multiFaux(), { dir, port, fallback: false, choices: "Other=faux/faux-3" });
	try {
		assert.equal(await agentModel(third.t), "faux/faux-1@off", "a choice missing from PI_MODEL_CHOICES is ignored");
	} finally {
		await third.t.close();
		await cleanup();
	}
});

test("model plugin: a button drawn by the agent with command-looking data goes to the model and does not switch", async () => {
	const faux = multiFaux();
	const seen: string[] = [];
	faux.setResponses([
		fauxAssistantMessage(
			'Pick one:\n\n<tg-button-row><tg-button type="callback_data" data="/model 0:deadbeef">Fast</tg-button></tg-button-row>',
		),
		observe((messages) => seen.push(lastUserText(messages)), fauxAssistantMessage("agent button reached the model")),
	]);
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const { t } = await setup(faux, { dir, port });
	try {
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "draw a button"));
		const answer = await waitFor(() => port.created(CHAT).find((m) => m.text.includes("Pick one")), {
			what: "agent buttons",
		});
		await t.agent.channel.handleUpdate(callbackUpdate(CHAT, answer.id, "/model 0:deadbeef", { queryId: "agent-tap" }));
		await waitFor(() => port.textsIn(CHAT).includes("agent button reached the model"), { what: "model answer" });
		assert.match(seen[0] ?? "", /^\/model 0:deadbeef\n\n\(button under your message:/);
		assert.equal(await agentModel(t), "faux/faux-1@off", "the model choice did not change");
	} finally {
		await t.close();
		await cleanup();
	}
});

test("model plugin: duplicate command delivery and duplicate callback delivery run once", async () => {
	const faux = multiFaux();
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const { t } = await setup(faux, { dir, port });
	try {
		const update = textUpdate(CHAT, 1, "/model Fast");
		await Promise.all([t.agent.channel.handleUpdate(update), t.agent.channel.handleUpdate(update)]);
		await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("This chat now uses Fast")), {
			what: "confirmation",
		});
		await sleep(150);
		assert.equal(port.textsIn(CHAT).filter((text) => text.includes("This chat now uses Fast")).length, 1);

		await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/model"));
		const menu = await waitFor(() => port.created(CHAT).find((m) => m.text.includes("Choose a model")), {
			what: "menu",
		});
		const data = /data="(\/model 1:[a-f0-9]{8})"/.exec(menu.text)?.[1];
		assert.ok(data);
		const tap = callbackUpdate(CHAT, menu.id, data, { queryId: "same-query" });
		await Promise.all([t.agent.channel.handleUpdate(tap), t.agent.channel.handleUpdate(tap)]);
		await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("This chat now uses Thinker")), {
			what: "tap confirmation",
		});
		await sleep(150);
		assert.equal(port.textsIn(CHAT).filter((text) => text.includes("This chat now uses Thinker")).length, 1);
	} finally {
		await t.close();
		await cleanup();
	}
});

test("model plugin: an unauthenticated choice is refused when tapped or typed", async () => {
	const faux = multiFaux();
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const { t } = await setup(faux, { dir, port });
	try {
		t.agent.models.setProvider({
			...faux.provider,
			id: "denied",
			auth: { apiKey: { name: "Denied", resolve: async () => undefined } },
			getModels: () => faux.models,
		});
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/model Denied"));
		await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("Cannot use Denied: not logged in")), {
			what: "refusal",
		});
		assert.equal(await agentModel(t), "faux/faux-1@off");
	} finally {
		await t.close();
		await cleanup();
	}
});

test("model plugin: fallback starts with the selected model before the configured chain", async () => {
	const faux = multiFaux();
	const calls: string[] = [];
	faux.setResponses([
		(_context, _options, _state, model) => {
			calls.push(model.id);
			return fauxAssistantMessage("temporary failure", { stopReason: "error", errorMessage: "provider down" });
		},
		(_context, _options, _state, model) => {
			calls.push(model.id);
			return fauxAssistantMessage("fallback answer");
		},
	]);
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const { t } = await setup(faux, { dir, port });
	try {
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/model Fast"));
		await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("This chat now uses Fast")), {
			what: "selected",
		});
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "work"));
		await waitFor(() => port.textsIn(CHAT).includes("fallback answer"), { what: "fallback answer" });
		assert.deepEqual(calls, ["faux-2", "faux-1"]);
	} finally {
		await t.close();
		await cleanup();
	}
});

test("model plugin: with rich messages disabled /model prints text commands", async () => {
	const faux = multiFaux();
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const { t } = await setup(faux, { dir, port, rich: false });
	try {
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/model"));
		const menu = await waitFor(
			() => port.created(CHAT).find((m) => m.text.includes("Choose with one of these commands")),
			{
				what: "plain menu",
			},
		);
		assert.equal(menu.rich, undefined);
		assert.ok(!menu.text.includes("<tg-button"));
		assert.match(menu.text, /\/model Fast — faux\/faux-2@off/);
		assert.match(menu.text, /\/model default — use the configured model/);
	} finally {
		await t.close();
		await cleanup();
	}
});

test("plugin commands: a duplicate command name is rejected and the first registration wins", async () => {
	const faux = multiFaux();
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	try {
		const plugin = join(dir, "first.mjs");
		await writeFile(
			plugin,
			'export default (ctx) => { ctx.channel({ commands: [{ command: "model", description: "owner command", run: (c) => c.reply("owner model") }] }); return { name: "first" }; };\n',
		);
		const t = await startTestAgent({
			dir,
			faux,
			port,
			config: { PI_PLUGINS: `${plugin},model`, TELEGRAM_RICH: "auto" },
			deps: { pluginEnv: PLUGIN_ENV },
		});
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/model"));
		await waitFor(() => port.textsIn(CHAT).includes("owner model"), { what: "owner reply" });
		assert.ok(t.logs.some((line) => line.includes("plugin_command_rejected") && line.includes("model")));
		assert.ok(!port.textsIn(CHAT).some((text) => text.includes("Choose a model")));
		await t.close();
	} finally {
		await cleanup();
	}
});

test("model plugin: without the plugin /model still goes to the model as ordinary text", async () => {
	const faux = newFaux();
	const seen: string[] = [];
	faux.setResponses([observe((messages) => seen.push(lastUserText(messages)), fauxAssistantMessage("model saw it"))]);
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	try {
		const t = await startTestAgent({ dir, faux, port });
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/model Fast"));
		await waitFor(() => port.textsIn(CHAT).includes("model saw it"), { what: "answer" });
		assert.equal(seen[0], "/model Fast");
		await t.close();
	} finally {
		await cleanup();
	}
});

test("model plugin: a startup fallback is not the configured model; /model default takes the primary once usable", async () => {
	const faux = multiFaux();
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: {
			...MODEL_CONFIG,
			PI_PROVIDER: "later",
			PI_MODEL: "faux-thinker",
			PI_THINKING: "high",
			PI_FALLBACK_MODELS: "faux/faux-1@off",
		},
		deps: { pluginEnv: { PI_MODEL_CHOICES: "faux/faux-thinker" } },
	});
	try {
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/model"));
		const menu = await waitFor(() => port.created(CHAT).find((m) => m.text.includes("Choose a model")), {
			what: "menu",
		});
		assert.match(menu.text, /data="\/model 0:/);
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/model faux/faux-thinker@high"));
		await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("thinking high")), {
			what: "an item without @thinking has the configured level",
		});

		await t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "/model default"));
		await waitFor(
			() => port.textsIn(CHAT).some((text) => text.includes("later/faux-thinker is unavailable (unknown model)")),
			{ what: "unavailable default" },
		);
		assert.equal(await agentModel(t), "faux/faux-1@off", "the chat stays on a model that works");

		t.agent.models.setProvider({
			...faux.provider,
			id: "later",
			getModels: () => faux.models.map((model) => ({ ...model, provider: "later" })),
		});
		faux.setResponses([fauxAssistantMessage("back on the primary")]);
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 5, "work"));
		await waitFor(() => port.textsIn(CHAT).includes("back on the primary"), { what: "answer" });
		assert.equal(await agentModel(t), "later/faux-thinker@high", "the fallback chain moves the chat back");
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 6, "/model faux/faux-thinker@high"));
		await waitFor(() => port.textsIn(CHAT).filter((text) => text.includes("uses faux/faux-thinker")).length === 2, {
			what: "listed choice",
		});
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 4, "/model default"));
		await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("(later/faux-thinker, thinking high)")), {
			what: "configured default",
		});
		assert.equal(await agentModel(t), "later/faux-thinker@high");
	} finally {
		await t.close();
		await cleanup();
	}
});

/** `count` listed choices the catalog does not know, then one that works. */
function longChoices(count: number): string {
	const unknown = Array.from({ length: count }, (_, i) => `Choice${i}=faux/missing-${i}`);
	return [...unknown, "Last=faux/faux-2"].join(",");
}

test("plugin commands: a plain menu over Telegram's limit is split, and every part takes command taps", async () => {
	const faux = multiFaux();
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const { t } = await setup(faux, { dir, port, rich: false, choices: longChoices(150) });
	try {
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/model"));
		const last = await waitFor(() => port.created(CHAT).find((m) => m.text.includes("/model default —")), {
			what: "end of the menu",
		});
		const parts = port.created(CHAT);
		assert.ok(parts.length > 1);
		assert.ok(parts.every((m) => m.text.length <= 4096));
		const menu = parts.map((m) => m.text).join("\n");
		for (let i = 0; i < 150; i++) assert.ok(menu.includes(`/model Choice${i} — faux/missing-${i}@off`), `${i}`);
		assert.deepEqual(
			parts.map((m) => m.replyTo !== undefined),
			parts.map((_, index) => index === 0),
		);

		await sleep(100);
		await t.agent.channel.handleUpdate(callbackUpdate(CHAT, last.id, "/model Last", { queryId: "last-part" }));
		await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("This chat now uses Last")), {
			what: "tap on the last part",
		});
	} finally {
		await t.close();
		await cleanup();
	}
});

test("plugin commands: a rich menu over the block limit is split between button rows", async () => {
	const faux = multiFaux();
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const { t } = await setup(faux, { dir, port, choices: longChoices(450) });
	try {
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/model"));
		const last = await waitFor(() => port.created(CHAT).find((m) => m.text.includes(">Last</tg-button>")), {
			what: "end of the menu",
		});
		const parts = port.created(CHAT);
		assert.ok(parts.length > 1);
		const lines = parts.flatMap((m) => m.text.split("\n")).filter((line) => line.includes("tg-button"));
		assert.equal(lines.length, 452, "451 choices and Default");
		assert.ok(lines.every((line) => /^<tg-button-row>.*<\/tg-button-row>$/.test(line)));

		await sleep(100);
		const data = /data="(\/model 450:[a-f0-9]{8})"/.exec(last.text)?.[1];
		assert.ok(data);
		await t.agent.channel.handleUpdate(callbackUpdate(CHAT, last.id, data, { queryId: "second-part" }));
		await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("This chat now uses Last")), {
			what: "tap on the second part",
		});
	} finally {
		await t.close();
		await cleanup();
	}
});

test("/help and /start split a long plugin command list", async () => {
	const faux = multiFaux();
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	try {
		const plugin = join(dir, "many.mjs");
		await writeFile(
			plugin,
			'export default (ctx) => { ctx.channel({ commands: Array.from({ length: 30 }, (_, i) => ({ command: "choice_" + i, description: "d".repeat(200), run: () => {} })) }); return { name: "many" }; };\n',
		);
		const t = await startTestAgent({ dir, faux, port, config: { PI_PLUGINS: plugin } });
		for (const [id, command] of ["/help", "/start"].entries()) {
			const before = port.created(CHAT).length;
			await t.agent.channel.handleUpdate(textUpdate(CHAT, id + 1, command));
			const parts = port.created(CHAT).slice(before);
			assert.ok(parts.length > 1, command);
			assert.ok(parts.every((m) => m.text.length <= 4096));
			const help = parts.map((m) => m.text).join("\n");
			for (let i = 0; i < 30; i++) assert.ok(help.includes(`/choice_${i} - ddd`), `${command} ${i}`);
		}
		await t.close();
	} finally {
		await cleanup();
	}
});

test("plugin commands: a tap that outruns the record of its menu still runs the command", async () => {
	const faux = multiFaux();
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	let release = () => {};
	const answer = new Promise<void>((resolve) => {
		release = resolve;
	});
	const send = port.sendMessage.bind(port);
	// Telegram shows the menu at once; the answer to sendMessage, and so the record, comes later.
	port.sendMessage = async (chatId, text, options, signal) => {
		const id = await send(chatId, text, options, signal);
		if (text.includes("Choose a model")) await answer;
		return id;
	};
	const { t } = await setup(faux, { dir, port });
	try {
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/model"));
		const menu = await waitFor(() => port.created(CHAT).find((m) => m.text.includes("Choose a model")), {
			what: "menu",
		});
		const data = /data="(\/model 0:[a-f0-9]{8})"/.exec(menu.text)?.[1];
		assert.ok(data);
		const tap = t.agent.channel.handleUpdate(callbackUpdate(CHAT, menu.id, data, { queryId: "early" }));
		await sleep(150);
		release();
		await tap;
		await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("This chat now uses Fast")), {
			what: "command from the early tap",
		});
		assert.equal(faux.state.callCount, 0, "the tap did not reach the model");
	} finally {
		release();
		await t.close();
		await cleanup();
	}
});

test("model plugin: provider/model without @thinking picks the only listed level and refuses to guess", async () => {
	const faux = multiFaux();
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const { t } = await setup(faux, { dir, port });
	try {
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/model faux/faux-thinker"));
		await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("This chat now uses Thinker")), {
			what: "unique match",
		});
		assert.equal(await agentModel(t), "faux/faux-thinker@low");
	} finally {
		await t.close();
	}

	const two = await setup(multiFaux(), { dir, port, choices: "Low=faux/faux-thinker@low,High=faux/faux-thinker@high" });
	try {
		await two.t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "/model faux/faux-thinker"));
		await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("several choices use faux/faux-thinker")), {
			what: "ambiguous",
		});
		await two.t.agent.channel.handleUpdate(textUpdate(CHAT, 3, "/model faux/faux-thinker@high"));
		await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("This chat now uses High")), {
			what: "explicit level",
		});
	} finally {
		await two.t.close();
		await cleanup();
	}
});

test("model plugin: a staff lane created after /model keeps the service model", async () => {
	const faux = multiFaux();
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const shWorkdir = join(dir, "sh-work");
	await mkdir(shWorkdir);
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: MODEL_CONFIG,
		deps: { pluginEnv: { ...PLUGIN_ENV, PI_LANES: "1", PI_LANES_SH_WORKDIR: shWorkdir } },
	});
	try {
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/model Fast"));
		await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("This chat now uses Fast")), {
			what: "selected",
		});
		const id = await t.agent.lanes?.shConversation();
		assert.ok(id);
		const staff = await (await t.agent.harness.conversation(id, BG))?.agent(BG);
		assert.equal(`${staff?.model?.modelId}@${staff?.thinkingLevel}`, "faux-1@off");
		assert.equal(await agentModel(t), "faux/faux-2@off");
	} finally {
		await t.close();
		await cleanup();
	}
});

test("model plugin: a helper of a switched chat runs on the chat's model", async () => {
	const faux = multiFaux();
	const calls: string[] = [];
	faux.setResponses(
		Array.from({ length: 4 }, () => (context, _options, _state, model) => {
			const start = context.messages.at(-1)?.role === "user" && lastUserText(context.messages) === "delegate";
			calls.push(model.id);
			return start
				? fauxAssistantMessage(fauxToolCall("helper", { task: "look" }), { stopReason: "toolUse" })
				: fauxAssistantMessage("done");
		}),
	);
	const { dir, cleanup } = await tempDir();
	const port = new FakeTelegram();
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: { ...MODEL_CONFIG, PI_PLUGINS: "model,helpers" },
		deps: { pluginEnv: PLUGIN_ENV },
	});
	try {
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "/model Fast"));
		await waitFor(() => port.textsIn(CHAT).some((text) => text.includes("This chat now uses Fast")), {
			what: "selected",
		});
		await t.agent.channel.handleUpdate(textUpdate(CHAT, 2, "delegate"));
		await waitFor(() => calls.length >= 3, { what: "helper request" });
		assert.deepEqual([...new Set(calls)], ["faux-2"]);
	} finally {
		await t.close();
		await cleanup();
	}
});
