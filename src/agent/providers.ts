import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model, Provider, ThinkingLevelMap } from "@earendil-works/pi-ai";
import { getApiProvider, getApiProviders } from "@earendil-works/pi-ai/compat";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { piAgentDir } from "../config/pi-home.ts";

/**
 * `models.json` exists but cannot be used (invalid JSON, unsupported `api`, malformed entry). The message
 * names the file and what to fix, instead of the provider silently looking unknown.
 */
export class ModelsJsonError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ModelsJsonError";
	}
}

interface ModelsJsonModel {
	readonly id: string;
	readonly name?: string;
	readonly api?: Api;
	readonly reasoning?: boolean;
	readonly thinkingLevelMap?: ThinkingLevelMap;
	readonly compat?: Record<string, unknown>;
	readonly contextWindow?: number;
	readonly maxTokens?: number;
	readonly input?: readonly string[];
}

interface ModelsJsonProvider {
	readonly name?: string;
	readonly baseUrl?: string;
	readonly api?: Api;
	readonly apiKey?: string;
	readonly compat?: Record<string, unknown>;
	readonly models?: readonly ModelsJsonModel[];
}

interface ModelsJsonFile {
	readonly providers?: Readonly<Record<string, ModelsJsonProvider>>;
}

type ApiImpl = NonNullable<ReturnType<typeof getApiProvider>>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The entry for `id` in `models.json`, or undefined when the file or the entry is absent. A file that exists
 * but is broken throws `ModelsJsonError`: only a missing file or entry means "unknown provider".
 */
function readProviderConfig(id: string, agentDir: string): { config: ModelsJsonProvider; path: string } | undefined {
	const path = join(agentDir, "models.json");
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new ModelsJsonError(
			`cannot read models.json at ${path}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw new ModelsJsonError(
			`models.json at ${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const config = (parsed as ModelsJsonFile | null)?.providers?.[id];
	if (config === undefined) return undefined;
	if (!isRecord(config)) {
		throw new ModelsJsonError(`models.json at ${path}: provider ${JSON.stringify(id)} must be an object`);
	}
	return { config, path };
}

function parseApiKeyConfig(apiKey: string | undefined): { envVar?: string; staticKey?: string } {
	if (!apiKey) return {};
	const m = apiKey.match(/^\$\{?([A-Za-z0-9_]+)\}?$/);
	return m?.[1] ? { envVar: m[1] } : { staticKey: apiKey };
}

/** Provider-level and model-level `compat` merged as pi documents it: model keys win, neither means auto-detect. */
function mergeCompat(
	providerCompat: Record<string, unknown> | undefined,
	modelCompat: Record<string, unknown> | undefined,
	where: string,
	path: string,
): Record<string, unknown> | undefined {
	for (const [level, compat] of [
		["provider", providerCompat],
		["model", modelCompat],
	] as const) {
		if (compat !== undefined && !isRecord(compat)) {
			throw new ModelsJsonError(`models.json at ${path}: ${level} compat of ${where} must be an object`);
		}
	}
	if (providerCompat === undefined && modelCompat === undefined) return undefined;
	return { ...providerCompat, ...modelCompat };
}

function parseModelEntry(id: string, path: string, entry: ModelsJsonModel): ModelsJsonModel {
	if (!isRecord(entry) || typeof entry.id !== "string" || entry.id === "") {
		throw new ModelsJsonError(
			`models.json at ${path}: every model of provider ${JSON.stringify(id)} needs a string id`,
		);
	}
	return entry as unknown as ModelsJsonModel;
}

function createModel(
	id: string,
	config: ModelsJsonProvider,
	path: string,
	defaultApi: Api,
	baseUrl: string,
	implFor: (api: Api, where: string) => ApiImpl,
	entry: ModelsJsonModel,
): Model<Api> {
	const m = parseModelEntry(id, path, entry);
	const where = `model ${JSON.stringify(m.id)} of provider ${JSON.stringify(id)}`;
	const api = m.api ?? defaultApi;
	implFor(api, where);
	if (m.thinkingLevelMap !== undefined && !isRecord(m.thinkingLevelMap)) {
		throw new ModelsJsonError(`models.json at ${path}: thinkingLevelMap of ${where} must be an object`);
	}
	const compat = mergeCompat(config.compat, m.compat, where, path);
	return {
		id: m.id,
		name: m.name ?? m.id,
		api,
		baseUrl,
		provider: id,
		// Non-reasoning unless the file says so, as pi documents it: simple servers reject thinking parameters.
		reasoning: m.reasoning === true,
		...(m.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: m.thinkingLevelMap }),
		...(compat === undefined ? {} : { compat: compat as Model<Api>["compat"] }),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: m.contextWindow ?? 128_000,
		maxTokens: m.maxTokens ?? 16_384,
		input: (m.input as ("text" | "image")[]) ?? ["text"],
		type: "chat" as const,
	};
}

function createModelList(
	id: string,
	config: ModelsJsonProvider,
	path: string,
	defaultApi: Api,
	baseUrl: string,
	implFor: (api: Api, where: string) => ApiImpl,
): Model<Api>[] {
	if (config.models !== undefined && !Array.isArray(config.models)) {
		throw new ModelsJsonError(`models.json at ${path}: models of provider ${JSON.stringify(id)} must be an array`);
	}
	return (config.models ?? []).map((entry) => createModel(id, config, path, defaultApi, baseUrl, implFor, entry));
}

function loadFromModelsJson(id: string, agentDir = piAgentDir(process.env)): Provider | undefined {
	const found = readProviderConfig(id, agentDir);
	if (!found) return undefined;
	const { config, path } = found;

	const defaultApi: Api = config.api ?? "openai-completions";
	const impls = new Map<Api, ApiImpl>();
	const implFor = (api: Api, where: string): ApiImpl => {
		let impl = impls.get(api);
		if (!impl) {
			impl = getApiProvider(api);
			if (!impl) {
				const supported = getApiProviders()
					.map((provider) => provider.api)
					.sort()
					.join(", ");
				throw new ModelsJsonError(
					`models.json at ${path}: ${where} uses unsupported api ${JSON.stringify(api)}; supported apis: ${supported}`,
				);
			}
			impls.set(api, impl);
		}
		return impl;
	};
	implFor(defaultApi, `provider ${JSON.stringify(id)}`);

	const { envVar, staticKey } = parseApiKeyConfig(config.apiKey);
	const baseUrl = config.baseUrl ?? "";
	const modelsList = createModelList(id, config, path, defaultApi, baseUrl, implFor);

	return {
		id,
		name: config.name ?? id,
		baseUrl,
		auth: {
			apiKey: {
				name: `${config.name ?? id} API key`,
				resolve: async ({ ctx, credential, signal }) => {
					signal?.throwIfAborted();
					if (credential?.key) {
						return { auth: { apiKey: credential.key }, source: "stored credential" };
					}
					if (staticKey) {
						return { auth: { apiKey: staticKey }, source: "models.json" };
					}
					if (envVar) {
						const val = (await ctx?.env?.(envVar)) ?? process.env[envVar];
						if (val) return { auth: { apiKey: val }, source: envVar };
					}
					return undefined;
				},
			},
		},
		getModels: () => modelsList,
		getAllModels: () => modelsList,
		// Dispatch by the model's own api: a model may override the provider default.
		stream: (model, context, options) =>
			implFor(model.api, `model ${JSON.stringify(model.id)} of provider ${JSON.stringify(id)}`).stream(
				model,
				context,
				options,
			),
		streamSimple: (model, context, options) =>
			implFor(model.api, `model ${JSON.stringify(model.id)} of provider ${JSON.stringify(id)}`).streamSimple(
				model,
				context,
				options,
			),
	};
}

/**
 * The pi-ai provider for an id. Anthropic is loaded directly; any other built-in provider comes from the full
 * catalog, which is loaded only when needed. Custom providers defined in `models.json` serve as fallback.
 * Throws `ModelsJsonError` when `models.json` exists but is broken; undefined means genuinely unknown.
 */
export async function loadProvider(id: string): Promise<Provider | undefined> {
	if (id === "anthropic") return anthropicProvider() as unknown as Provider;
	const { builtinProviders } = await import("@earendil-works/pi-ai/providers/all");
	const builtin = builtinProviders().find((provider) => provider.id === id);
	if (builtin) return builtin;
	return loadFromModelsJson(id);
}
