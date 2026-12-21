import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgentModels, resolveModel } from "../../src/agent/models.ts";
import { createFileCredentialStore } from "../../src/auth/credential-store.ts";
import { tempDir, testConfig } from "../helpers/agent.ts";

test("Claude Opus 5.6 and Sonnet 5.6 resolve with high thinking from the stock catalog", async () => {
	const { dir, cleanup } = await tempDir();
	try {
		const credentials = createFileCredentialStore(dir);
		const models = await createAgentModels({ provider: "anthropic", credentials });
		for (const id of ["claude-opus-5-6", "claude-sonnet-5-6"]) {
			const config = testConfig(dir, { PI_PROVIDER: "anthropic", PI_MODEL: id, PI_THINKING: "high" });
			assert.equal(
				resolveModel(models, { provider: config.provider, modelId: config.modelId }, config.thinkingLevel).id,
				id,
			);
		}
	} finally {
		await cleanup();
	}
});
