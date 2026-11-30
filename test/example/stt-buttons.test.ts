import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CHOICES_GUIDE, preambleText } from "../../src/agent/prompt.ts";
import { markChosen } from "../../src/format/rich.ts";
import { deepgramEndpoint } from "../../src/media/deepgram.ts";
import { createOpenAiStt, parseOpenAiTranscript, withFallback } from "../../src/media/openai-stt.ts";
import { type Stt, SttError } from "../../src/media/stt.ts";

const signal = new AbortController().signal;

test("openai stt: posts model, language and the audio; reads text and language", async () => {
	let form: FormData | undefined;
	let auth = "";
	const fetchImpl = (async (_url: string, init: RequestInit) => {
		form = init.body as FormData;
		auth = (init.headers as Record<string, string>).Authorization ?? "";
		return new Response(JSON.stringify({ text: " привет ", languages: [{ code: "ru" }] }), { status: 200 });
	}) as unknown as typeof fetch;
	const stt = createOpenAiStt("k", { language: "ru", fetchImpl });
	assert.deepEqual(await stt.transcribe(new Uint8Array([1]), "audio/ogg", signal), { text: "привет", language: "ru" });
	assert.equal(auth, "Bearer k");
	assert.equal(form?.get("model"), "gpt-transcribe");
	assert.equal(form?.get("languages[]"), "ru");
	assert.equal((form?.get("file") as File | null)?.name, "voice.ogg");
});

test("openai stt: HTTP errors map to failure kinds; a body without text is unavailable", async () => {
	const status = (code: number) =>
		createOpenAiStt("k", { fetchImpl: (async () => new Response("{}", { status: code })) as unknown as typeof fetch });
	await assert.rejects(status(401).transcribe(new Uint8Array([1]), "", signal), (e: SttError) => e.kind === "auth");
	await assert.rejects(status(429).transcribe(new Uint8Array([1]), "", signal), (e: SttError) => e.kind === "quota");
	assert.throws(
		() => parseOpenAiTranscript({}),
		(e: SttError) => e.kind === "unavailable",
	);
	assert.deepEqual(parseOpenAiTranscript({ text: "x" }), { text: "x" });
});

test("withFallback: the fallback gets the audio after any failure of the primary", async () => {
	const failing: Stt = {
		transcribe: async () => {
			throw new SttError("unavailable", "down");
		},
	};
	const backup: Stt = { transcribe: async () => ({ text: "backup" }) };
	assert.deepEqual(await withFallback(failing, backup).transcribe(new Uint8Array(), "", signal), { text: "backup" });
	assert.equal(withFallback(failing, undefined), failing);
});

test("deepgram endpoint: the model is configurable, nova-3 by default", () => {
	assert.match(deepgramEndpoint(), /model=nova-3&/);
	assert.match(deepgramEndpoint("nova-2"), /model=nova-2&/);
});

const button = (data: string, label: string) => `<tg-button type="callback_data" data="${data}">${label}</tg-button>`;

test("loose buttons: a tap disables only its own group of button lines; prose separates groups", () => {
	const text = [
		"First question?",
		"",
		`${button("a1", "1️⃣")} yes`,
		"",
		`${button("a2", "2️⃣")} no`,
		"",
		"Second question?",
		"",
		`${button("b1", "1️⃣")} now`,
		`${button("b2", "2️⃣")} later`,
	].join("\n");
	const marked = markChosen(text, "a2") ?? "";
	const [first, second] = marked.split("Second question?");
	assert.ok(!(first ?? "").includes('type="callback_data"'), "the first group is disabled");
	assert.equal((second?.match(/type="callback_data"/g) ?? []).length, 2, "the second group stays answerable");
	assert.ok((first ?? "").includes("✅"));
});

test("choicesGuide: an owner's guide replaces the default guidance on buttons", () => {
	const owned = preambleText("/w", true, "OWNER GUIDE");
	assert.ok(owned.includes("OWNER GUIDE"));
	assert.ok(!owned.includes(DEFAULT_CHOICES_GUIDE));
	assert.ok(preambleText("/w", true).includes(DEFAULT_CHOICES_GUIDE));
	assert.ok(!preambleText("/w", false, "OWNER GUIDE").includes("OWNER GUIDE"), "HTML mode has no buttons");
});
