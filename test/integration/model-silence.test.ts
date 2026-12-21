import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { lastUserText, untilAborted } from "../helpers/faux-steps.ts";
import { textUpdate } from "../helpers/updates.ts";

test("silence aborts one request and gives the same input to the next model once", async () => {
	const { dir, cleanup } = await tempDir();
	const previous = process.env.PI_MODEL_FIRST_CHUNK_MS;
	process.env.PI_MODEL_FIRST_CHUNK_MS = "150";
	const faux = newFaux({ models: [{ id: "model-1" }, { id: "model-2" }] });
	const port = new FakeTelegram();
	const calls: string[] = [];
	let aborted = false;
	faux.setResponses([
		(context, options, state, model) => {
			calls.push(`${model.id}/${lastUserText(context.messages)}`);
			options?.signal?.addEventListener(
				"abort",
				() => {
					aborted = true;
				},
				{ once: true },
			);
			return untilAborted(context, options, state, model);
		},
		(context, _options, _state, model) => {
			calls.push(`${model.id}/${lastUserText(context.messages)}`);
			return fauxAssistantMessage("restored");
		},
	]);
	const agent = await startTestAgent({
		dir,
		port,
		faux,
		config: { PI_MODEL: "model-1", PI_FALLBACK_MODELS: "faux/model-2" },
	});
	try {
		const update = textUpdate(CHAT, 1, "probe");
		await agent.agent.channel.handleUpdate(update);
		await waitFor(() => port.textsIn(CHAT).includes("restored"));
		await agent.agent.channel.handleUpdate(update);
		assert.equal(aborted, true);
		assert.deepEqual(calls, ["model-1/probe", "model-2/probe"]);
		assert.deepEqual(port.textsIn(CHAT), ["restored"]);
		assert.equal(port.count("sendMessage"), 1);
	} finally {
		if (previous === undefined) delete process.env.PI_MODEL_FIRST_CHUNK_MS;
		else process.env.PI_MODEL_FIRST_CHUNK_MS = previous;
		await agent.close();
		await cleanup();
	}
});
