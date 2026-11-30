import { kindForStatus } from "./deepgram.ts";
import { type Stt, SttError, type Transcript } from "./stt.ts";

const ENDPOINT = "https://api.openai.com/v1/audio/transcriptions";
export const DEFAULT_OPENAI_STT_MODEL = "gpt-transcribe";
const TIMEOUT_MS = 60_000;

export type OpenAiSttOptions = {
	readonly model?: string;
	/** ISO code such as `ru`; unset lets the service detect the language. */
	readonly language?: string;
	readonly endpoint?: string;
	readonly fetchImpl?: typeof fetch;
};

type OpenAiResponse = { text?: unknown; language?: unknown; languages?: { code?: unknown }[] };

function extensionFor(mime: string): string {
	if (/ogg|opus/.test(mime)) return "ogg";
	if (/webm/.test(mime)) return "webm";
	if (/mp4|m4a|aac/.test(mime)) return "m4a";
	if (/mpeg|mp3/.test(mime)) return "mp3";
	if (/wav/.test(mime)) return "wav";
	return "ogg";
}

/** OpenAI transcription (`gpt-transcribe` by default): keeps every word as spoken. */
export function createOpenAiStt(apiKey: string, options: OpenAiSttOptions = {}): Stt {
	const fetchImpl = options.fetchImpl ?? fetch;
	const model = options.model ?? DEFAULT_OPENAI_STT_MODEL;
	return {
		async transcribe(bytes, mime, signal): Promise<Transcript> {
			const combined = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
			const form = formFor(bytes, mime, model, options.language);
			let response: Response;
			try {
				response = await fetchImpl(options.endpoint ?? ENDPOINT, {
					method: "POST",
					headers: { Authorization: `Bearer ${apiKey}` },
					body: form,
					signal: combined,
				});
			} catch {
				throw new SttError("unavailable", "openai speech service unreachable");
			}
			if (!response.ok)
				throw new SttError(kindForStatus(response.status), `openai speech service HTTP ${response.status}`);
			return parseOpenAiTranscript(await response.json().catch(() => undefined));
		},
	};
}

function formFor(bytes: Uint8Array, mime: string, model: string, language: string | undefined): FormData {
	const form = new FormData();
	form.append("model", model);
	if (language !== undefined) form.append("languages[]", language);
	const type = mime === "" ? "audio/ogg" : mime;
	form.append("file", new Blob([new Uint8Array(bytes)], { type }), `voice.${extensionFor(type)}`);
	return form;
}

export function parseOpenAiTranscript(raw: unknown): Transcript {
	const body = raw as OpenAiResponse | undefined;
	if (typeof body?.text !== "string") throw new SttError("unavailable", "openai speech service returned no text");
	const code = body.languages?.[0]?.code ?? body.language;
	const text = body.text.trim();
	return typeof code === "string" && code !== "" ? { text, language: code } : { text };
}

/** The primary service first; on any failure that is not our own abort, the fallback gets the same audio. */
export function withFallback(primary: Stt, fallback: Stt | undefined): Stt {
	if (fallback === undefined) return primary;
	return {
		async transcribe(bytes, mime, signal): Promise<Transcript> {
			try {
				return await primary.transcribe(bytes, mime, signal);
			} catch (error) {
				if (signal.aborted) throw error;
				return fallback.transcribe(bytes, mime, signal);
			}
		},
	};
}
