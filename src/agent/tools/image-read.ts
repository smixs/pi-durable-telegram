import { readFile, stat } from "node:fs/promises";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Api, ImageContent, Message, Model, Models, TextContent } from "@earendil-works/pi-ai";
import {
	AgentDoc,
	GenerationTask,
	type HookApi,
	type HookRegistration,
	hook,
	type ToolExecutionApi,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { createReadTool, DEFAULT_IMAGE_LIMITS, type ImageLimits, imageLimits } from "@earendil-works/pi-durable/tools";
import type { ImageFitter } from "./image-fit.ts";
import { type ImageMime, type ImageProbe, probeImage } from "./image-probe.ts";

/** Larger image files are not decoded to fit them (the Bot API's download limit is 20 MB). */
const MAX_FIT_BYTES = 50 * 1_048_576;
const MAX_DIMENSION = 8000;
const FALLBACK_MAX_BYTES = 3_932_160;
const HEADER_BYTES = 64 * 1024;
/** Images re-attached per request; older ones are replaced by a note to keep requests small. */
export const IMAGES_PER_REQUEST = 4;

export type ImageDetails = { imagePath: string; mime: ImageMime };

/** Largest raw image a model accepts: 3/4 of its base64 limit, else 3.75 MB. */
export function maxImageBytes(model: Model<Api> | undefined): number {
	const base64 = model?.inputLimits?.images?.resize?.maxBytes;
	return base64 === undefined ? FALLBACK_MAX_BYTES : Math.floor((base64 * 3) / 4);
}

export type ImageCheck = { ok: true; probe: ImageProbe } | { ok: false; reason: string };

/** Validate an image before it may be attached: type, byte size and dimensions. */
export function checkImage(bytes: Uint8Array, size: number, maxBytes: number): ImageCheck {
	const probe = probeImage(bytes);
	if (probe === undefined) return { ok: false, reason: "not a PNG, JPEG, WebP or GIF image" };
	const dims = probe.width === undefined ? "unknown size" : `${probe.width}x${probe.height}`;
	const tooWide = (probe.width ?? 0) > MAX_DIMENSION || (probe.height ?? 0) > MAX_DIMENSION;
	if (size > maxBytes || tooWide) {
		return {
			ok: false,
			reason:
				`Image too large to view (${megabytes(size)} MB, ${dims}; limit ${megabytes(maxBytes)} MB and ${MAX_DIMENSION} px). ` +
				"Downscale it first, e.g. with ImageMagick: `convert in.png -resize 2000x2000 out.jpg`",
		};
	}
	return { ok: true, probe };
}

function megabytes(bytes: number): string {
	return (bytes / 1_048_576).toFixed(1);
}

async function modelOf(models: Models, ref: { provider: string; modelId: string } | undefined) {
	return ref === undefined ? undefined : models.getModel(ref.provider, ref.modelId);
}

/**
 * `read` that recognizes images by content: it returns a short text and records the canonical path in `details`;
 * the generation hook attaches the bytes per request, so they never enter durable history. Other files go to the
 * stock `read`.
 */
export function createImageReadTool(fitter?: ImageFitter): ToolRegistration {
	const read = createReadTool() as unknown as ToolRegistration;
	return {
		...read,
		description: `${read.description} Images (PNG, JPEG, WebP, GIF) are shown to you as pictures.`,
		execute: async (args, api, context) => {
			const image = await inspectImage(String((args as { path: string }).path), api, context, fitter);
			return image ?? read.execute(args, api, context);
		},
	};
}

async function inspectImage(path: string, api: ToolExecutionApi, context: Context, fitter: ImageFitter | undefined) {
	const env = api.env;
	if (env === undefined) return undefined;
	const canonical = await env.canonicalPath(path, context);
	if (!canonical.ok) return undefined;
	const reader = await env.openBinaryReader(canonical.value, undefined, context);
	if (!reader.ok) return undefined;
	const [info, header] = await Promise.all([
		reader.value.info(context),
		reader.value.read(0, HEADER_BYTES, context),
	]).finally(() => reader.value.close(context));
	if (!info.ok || !header.ok || probeImage(header.value) === undefined) return undefined;
	const model = await modelOf(api.models, (await api.agent(context)).model);
	const check = checkImage(header.value, info.value.size, maxImageBytes(model));
	if (!check.ok) return oversized(canonical.value, header.value, check.reason, model, fitter);
	const { width, height, mime } = check.probe;
	const size = `${width ?? "?"}x${height ?? "?"}, ${megabytes(info.value.size)} MB`;
	const details: ImageDetails = { imagePath: canonical.value, mime };
	return { output: [text(`Image ${canonical.value} (${size}) is attached for viewing.`)], details };
}

/**
 * An image over the model's limits: with a fitter, decode and fit it now (the copy is cached for the requests that
 * attach it) and attach it if that works; otherwise, or when it cannot be prepared, the model-readable error.
 */
async function oversized(
	path: string,
	header: Uint8Array,
	reason: string,
	model: Model<Api> | undefined,
	fitter: ImageFitter | undefined,
) {
	const probe = probeImage(header);
	if (fitter === undefined || probe === undefined) return { output: [text(reason)], isError: true };
	const fitted = await fitFile(path, probe.mime, imageLimits(model), fitter);
	if (fitted?.kind !== "fitted") return { output: [text(reason)], isError: true };
	const from = `${probe.width ?? "?"}x${probe.height ?? "?"}`;
	const notes = fitted.notes.length === 0 ? "" : ` ${fitted.notes.join(" ")}`;
	const details: ImageDetails = { imagePath: path, mime: probe.mime };
	return {
		output: [
			text(`Image ${path} (${from}) is larger than the model takes; a fitted copy is attached for viewing.${notes}`),
		],
		details,
	};
}

async function fitFile(path: string, mime: string, limits: ImageLimits, fitter: ImageFitter) {
	try {
		const info = await stat(path);
		if (info.size > MAX_FIT_BYTES) return undefined;
		const bytes = await readFile(path);
		return await fitter.fit({ path, size: info.size, mtimeMs: info.mtimeMs }, bytes, mime, limits);
	} catch {
		return undefined;
	}
}

function text(value: string): TextContent {
	return { type: "text", text: value };
}

type ToolResult = Extract<Message, { role: "toolResult" }>;

/** The trusted image path of a `read` result: only `details` count, never text. */
export function imagePathOf(message: Message): string | undefined {
	if (message.role !== "toolResult" || message.toolName !== "read") return undefined;
	const details = message.details as JsonValue | undefined;
	if (details === null || typeof details !== "object" || Array.isArray(details)) return undefined;
	const path = (details as Record<string, JsonValue>).imagePath;
	return typeof path === "string" ? path : undefined;
}

/** Re-attach the newest images to the request; older ones get a note. Oversized ones are fitted when possible. */
export async function attachImages(
	messages: readonly Message[],
	options: { maxBytes: number; canView: boolean; fitter?: ImageFitter; limits?: ImageLimits },
): Promise<Message[]> {
	const positions = messages.flatMap((message, index) => (imagePathOf(message) === undefined ? [] : [index]));
	const recent = new Set(positions.slice(-IMAGES_PER_REQUEST));
	return Promise.all(
		messages.map(async (message, index) => {
			const path = imagePathOf(message);
			if (path === undefined) return message;
			const result = message as ToolResult;
			if (!options.canView) return appendContent(result, text("[this model cannot view images]"));
			if (!recent.has(index))
				return appendContent(result, text("[image omitted to save context; read it again to view]"));
			return appendContent(result, await loadImage(path, options.maxBytes, options.fitter, options.limits));
		}),
	);
}

function appendContent(message: ToolResult, part: TextContent | ImageContent): ToolResult {
	return { ...message, content: [...message.content, part] } as ToolResult;
}

async function loadImage(
	path: string,
	maxBytes: number,
	fitter?: ImageFitter,
	limits: ImageLimits = DEFAULT_IMAGE_LIMITS,
): Promise<TextContent | ImageContent> {
	try {
		const info = await stat(path);
		const canFit = fitter !== undefined && info.size <= MAX_FIT_BYTES;
		if (info.size > maxBytes && !canFit)
			return text(`[image no longer available: larger than ${megabytes(maxBytes)} MB]`);
		const bytes = await readFile(path);
		const check = checkImage(bytes, bytes.length, maxBytes);
		if (check.ok) return { type: "image", data: bytes.toString("base64"), mimeType: check.probe.mime };
		const probe = probeImage(bytes);
		if (fitter === undefined || probe === undefined) return text(`[image no longer available: ${check.reason}]`);
		const fitted = await fitter.fit({ path, size: info.size, mtimeMs: info.mtimeMs }, bytes, probe.mime, limits);
		return fitted.kind === "fitted" ? fitted.image : text(`[image no longer available: ${fitted.note}]`);
	} catch {
		return text("[image no longer available: file missing or unreadable]");
	}
}

async function requestModel(api: HookApi, context: Context) {
	const agent = await api.snapshot(AgentDoc, api.conversationId, context);
	return modelOf(api.models, agent?.model);
}

/** Generation hook that attaches image bytes for `read` results at request time, fitting oversized ones. */
export function createImageRequestHook(fitter?: ImageFitter): HookRegistration {
	return hook(GenerationTask, {
		beforeRequest: async (request, api, context) => {
			if (!request.messages.some((message) => imagePathOf(message) !== undefined)) return undefined;
			const model = await requestModel(api, context);
			const canView = model === undefined || model.input.includes("image");
			const options = {
				maxBytes: maxImageBytes(model),
				canView,
				limits: imageLimits(model),
				...(fitter === undefined ? {} : { fitter }),
			};
			return { messages: await attachImages(request.messages, options) };
		},
	});
}
