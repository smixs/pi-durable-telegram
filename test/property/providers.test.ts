import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { loadProvider, ModelsJsonError } from "../../src/agent/providers.ts";

let tempDir: string;

beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "pdt-providers-test-"));
	process.env.PI_CODING_AGENT_DIR = tempDir;
});

afterEach(() => {
	delete process.env.PI_CODING_AGENT_DIR;
	delete process.env.CUSTOM_TEST_API_KEY;
	rmSync(tempDir, { recursive: true, force: true });
});

test("loadProvider returns built-in providers", async () => {
	const anthropic = await loadProvider("anthropic");
	assert.ok(anthropic);
	assert.equal(anthropic.id, "anthropic");

	const deepseek = await loadProvider("deepseek");
	assert.ok(deepseek);
	assert.equal(deepseek.id, "deepseek");
});

test("loadProvider loads custom provider from models.json", async () => {
	const modelsConfig = {
		providers: {
			"custom.llm-v1": {
				name: "Custom LLM",
				baseUrl: "http://127.0.0.1:8000/v1",
				api: "openai-completions",
				// biome-ignore lint/suspicious/noTemplateCurlyInString: models.json literal env interpolation syntax
				apiKey: "${CUSTOM_TEST_API_KEY}",
				models: [
					{
						id: "custom-model",
						name: "Custom Model",
						reasoning: true,
						contextWindow: 64000,
						maxTokens: 4096,
					},
				],
			},
		},
	};
	writeFileSync(join(tempDir, "models.json"), JSON.stringify(modelsConfig), "utf8");
	process.env.CUSTOM_TEST_API_KEY = "test-secret-key";

	const provider = await loadProvider("custom.llm-v1");
	assert.ok(provider);
	assert.equal(provider.id, "custom.llm-v1");
	assert.equal(provider.name, "Custom LLM");
	assert.equal(provider.baseUrl, "http://127.0.0.1:8000/v1");

	const models = provider.getModels();
	assert.equal(models.length, 1);
	assert.equal(models[0]?.id, "custom-model");
	assert.equal(models[0]?.contextWindow, 64000);

	const resolved = await provider.auth?.apiKey?.resolve({
		ctx: {
			env: async (name: string) => process.env[name],
			fileExists: async () => false,
		},
		signal: new AbortController().signal,
	});
	assert.deepEqual(resolved, { auth: { apiKey: "test-secret-key" }, source: "CUSTOM_TEST_API_KEY" });
});

test("loadProvider returns undefined for unknown provider", async () => {
	assert.equal(await loadProvider("non-existent-provider-id"), undefined);
});

test("loadProvider returns undefined when models.json has no such provider", async () => {
	writeFileSync(
		join(tempDir, "models.json"),
		JSON.stringify({ providers: { other: { baseUrl: "http://127.0.0.1:8000/v1", models: [] } } }),
		"utf8",
	);
	assert.equal(await loadProvider("non-existent-provider-id"), undefined);
});

test("loadProvider reports invalid JSON in models.json", async () => {
	writeFileSync(join(tempDir, "models.json"), "{ not json", "utf8");
	await assert.rejects(loadProvider("custom.llm-v1"), (error: unknown) => {
		assert.ok(error instanceof ModelsJsonError);
		assert.match(error.message, /models\.json at .* is not valid JSON/);
		return true;
	});
});

test("loadProvider reports an unsupported provider api", async () => {
	writeFileSync(
		join(tempDir, "models.json"),
		JSON.stringify({
			providers: {
				"custom.llm-v1": { baseUrl: "http://127.0.0.1:8000/v1", api: "carrier-pigeon", models: [] },
			},
		}),
		"utf8",
	);
	await assert.rejects(loadProvider("custom.llm-v1"), (error: unknown) => {
		assert.ok(error instanceof ModelsJsonError);
		assert.match(error.message, /provider "custom\.llm-v1" uses unsupported api "carrier-pigeon"/);
		assert.match(error.message, /supported apis: .*openai-completions/);
		return true;
	});
});

test("loadProvider reports an unsupported model api", async () => {
	writeFileSync(
		join(tempDir, "models.json"),
		JSON.stringify({
			providers: {
				"custom.llm-v1": {
					baseUrl: "http://127.0.0.1:8000/v1",
					api: "openai-completions",
					models: [{ id: "custom-model", api: "carrier-pigeon" }],
				},
			},
		}),
		"utf8",
	);
	await assert.rejects(loadProvider("custom.llm-v1"), (error: unknown) => {
		assert.ok(error instanceof ModelsJsonError);
		assert.match(
			error.message,
			/model "custom-model" of provider "custom\.llm-v1" uses unsupported api "carrier-pigeon"/,
		);
		return true;
	});
});

test("custom models default to non-reasoning and read thinkingLevelMap and compat from models.json", async () => {
	writeFileSync(
		join(tempDir, "models.json"),
		JSON.stringify({
			providers: {
				"custom.llm-v1": {
					baseUrl: "http://127.0.0.1:8000/v1",
					api: "openai-completions",
					compat: { supportsDeveloperRole: false, supportsReasoningEffort: true },
					models: [
						{ id: "plain-model" },
						{
							id: "thinking-model",
							reasoning: true,
							thinkingLevelMap: { off: null, low: "low", high: "max" },
							compat: { supportsReasoningEffort: false },
						},
						{ id: "other-api-model", api: "anthropic-messages" },
					],
				},
				"bare.llm": {
					baseUrl: "http://127.0.0.1:9000/v1",
					models: [{ id: "bare-model" }],
				},
			},
		}),
		"utf8",
	);

	const provider = await loadProvider("custom.llm-v1");
	assert.ok(provider);
	const [plain, thinking, otherApi] = provider.getModels();

	assert.equal(plain?.reasoning, false);
	assert.equal(plain?.thinkingLevelMap, undefined);
	assert.deepEqual(plain?.compat, { supportsDeveloperRole: false, supportsReasoningEffort: true });

	assert.equal(thinking?.reasoning, true);
	assert.deepEqual(thinking?.thinkingLevelMap, { off: null, low: "low", high: "max" });
	// Model-level compat overrides provider-level keys, the rest is inherited.
	assert.deepEqual(thinking?.compat, { supportsDeveloperRole: false, supportsReasoningEffort: false });

	assert.equal(otherApi?.api, "anthropic-messages");
	assert.equal(otherApi?.reasoning, false);

	const bare = await loadProvider("bare.llm");
	assert.ok(bare);
	assert.equal(bare.getModels()[0]?.compat, undefined);
	assert.equal(bare.getModels()[0]?.thinkingLevelMap, undefined);
});
