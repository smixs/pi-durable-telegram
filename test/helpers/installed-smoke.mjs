// Copied beside the clean install by install.test.ts; imports resolve from that consumer's node_modules.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { openAgent, parseConfig } from "pi-durable-telegram";

await mkdir("work", { recursive: true });
const messageId = Number(process.argv[2] ?? "8");
const config = parseConfig({
	TELEGRAM_BOT_TOKEN: `123456:${"a".repeat(35)}`,
	TELEGRAM_ALLOWED_USER_IDS: "101",
	TELEGRAM_RICH: "never",
	PI_PROVIDER: "faux",
	PI_MODEL: "faux-1",
	PI_THINKING: "off",
	PI_WORKDIR: "work",
	PI_DATA_DIR: "data",
});
const faux = fauxProvider();
faux.setResponses([fauxAssistantMessage("Reply from the installed package")]);
const models = createModels();
models.setProvider(faux.provider);
const { promise, resolve } = Promise.withResolvers();
const port = {
	async setMyCommands() {},
	async sendChatAction() {},
	async sendMessage(chat, text, options) {
		resolve({ chat, text, replyTo: options.replyTo });
		return 7;
	},
};
const agent = await openAgent(config, { models, port, pluginEnv: {} });
const timer = setTimeout(() => assert.fail("installed bot did not respond"), 5000);
try {
	await agent.channel.start(agent.harness, BG, { polling: false, plugins: agent.plugins.report });
	await agent.channel.handleUpdate({
		update_id: messageId,
		message: {
			message_id: messageId,
			date: Math.floor(Date.now() / 1000),
			from: { id: 101, is_bot: false, first_name: "Test" },
			chat: { id: 101, type: "private", first_name: "Test" },
			text: "hello",
		},
	});
	assert.deepEqual(await promise, { chat: 101, text: "Reply from the installed package", replyTo: messageId });
	assert.equal(faux.state.callCount, 1);
} finally {
	clearTimeout(timer);
	await agent.channel.stop();
	await agent.harness.close(BG);
	await agent.plugins.close();
}
