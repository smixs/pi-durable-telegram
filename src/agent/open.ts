import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { AuthContext, MutableModels } from "@earendil-works/pi-ai";
import { type ConversationId, createRegistry, defineExtension, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { FileCredentialStore } from "../auth/credential-store.ts";
import { createTelegramChannel, type TelegramChannel } from "../channel/create.ts";
import { ChannelHookSet } from "../channel/hooks.ts";
import type { Config } from "../config/schema.ts";
import { type LaneBot, prepareLaneBot } from "../lanes/bot.ts";
import { prepareLanes } from "../lanes/extension.ts";
import type { Lanes } from "../lanes/lanes.ts";
import { stopWaitTimeoutMsFromEnv } from "../lanes/stop.ts";
import { createDeepgramStt, deepgramEndpoint } from "../media/deepgram.ts";
import { createOpenAiStt, withFallback } from "../media/openai-stt.ts";
import type { Stt } from "../media/stt.ts";
import { type LoadedPlugins, loadPlugins } from "../plugins/load.ts";
import { cancelReminderTask } from "../plugins/reminders/task.ts";
import type { FatalHandler } from "../runtime/fatal.ts";
import { errorSummary, type Logger, silentLogger } from "../runtime/log.ts";
import { ensurePrivateDir, makePrivate } from "../runtime/private-dir.ts";
import { textsProblems } from "../runtime/texts.ts";
import type { TelegramPort } from "../telegram/port.ts";
import { createEmptyAnswerExtension } from "./empty-answer.ts";
import { createMainModelFallbackExtension, mainCandidates, selectAvailableModel } from "./fallback.ts";
import { createAgentModels, resolveModel, StartupError } from "./models.ts";
import { createPromptExtension } from "./prompt.ts";
import { openRequestUsage } from "./request-usage.ts";
import { createSettings } from "./settings.ts";
import { buildSafeEnv } from "./tools/bash.ts";
import { createWorkspaceTools } from "./tools/workspace-tools.ts";

export type Agent = {
	readonly harness: Harness;
	readonly models: MutableModels;
	readonly channel: TelegramChannel;
	readonly config: Config;
	readonly plugins: LoadedPlugins;
	/** Lanes (`PI_LANES=1`): `pi-intake` socket and the quiet staff lane; the caller starts them after the channel. */
	readonly lanes?: Lanes;
	readonly laneBot?: LaneBot;
};

export type OpenAgentDeps = {
	/** Models to use instead of the configured provider (tests use pi-ai's faux provider). */
	readonly models?: MutableModels;
	readonly authContext?: AuthContext;
	readonly port?: TelegramPort;
	readonly stt?: Stt;
	readonly log?: Logger;
	readonly onFatal?: FatalHandler;
	/** Environment the agent's bash sees, before the allowlist filter; default `process.env`. */
	readonly shellEnv?: Readonly<Record<string, string | undefined>>;
	/** Environment plugins read, secrets included; default `process.env`. */
	readonly pluginEnv?: Readonly<Record<string, string | undefined>>;
	readonly previewIntervalMs?: number;
	readonly editRetryDelaysMs?: readonly number[];
	readonly limits?: { readonly downloadBytes?: number; readonly uploadBytes?: number };
	readonly now?: () => number;
};

export const DATABASE_FILE = "durable.sqlite";

/**
 * Open the agent: models and auth check, the Telegram channel, the registry (workspace tools, prompt, empty-answer
 * nudge, channel) and the Harness over SQLite in the data directory. The caller then runs `channel.start()`.
 */
export async function openAgent(config: Config, deps: OpenAgentDeps = {}): Promise<Agent> {
	const log = deps.log ?? silentLogger;
	await ensurePrivateDir(config.dataDir);
	const models = deps.models ?? (await defaultModels(config, deps.authContext));
	const selected = await selectAvailableModel(models, mainCandidates(config));
	if (!selected) {
		resolveModel(models, { provider: config.provider, modelId: config.modelId }, config.thinkingLevel);
		throw new StartupError(`not logged in: run \`pi-durable-telegram login ${config.provider}\``, 4);
	}
	const ref = selected.model;
	resolveModel(models, ref, selected.thinkingLevel);
	const env = deps.pluginEnv ?? process.env;
	warnTextsProblems(log);
	const staffStopTimeoutMs = stopWaitTimeoutMsFromEnv(env, log);
	const hooks = new ChannelHookSet();
	const stt = deps.stt ?? sttFor(config);
	const now = deps.now ?? Date.now;
	const defaults = { model: ref, thinkingLevel: selected.thinkingLevel, cwd: config.workdir };
	// What the settings name, which plugins see; `ref` is what runs when that one is unavailable at startup.
	const configured = {
		model: { provider: config.provider, modelId: config.modelId },
		thinkingLevel: config.thinkingLevel,
	};
	const delivery = {
		model: ref,
		rich: config.telegramRich === "auto",
		log,
		...optional({ previewIntervalMs: deps.previewIntervalMs, editRetryDelaysMs: deps.editRetryDelaysMs }),
	};
	const laneBot = prepareLaneBot(env, config, {
		...delivery,
		defaults,
		stt,
		now,
		onFatal: deps.onFatal ?? ((reason) => log.error("fatal", { reason })),
		...optional({ downloadLimit: deps.limits?.downloadBytes }),
	});
	const channel = createTelegramChannel({
		...delivery,
		hooks,
		configuredModel: configured,
		botToken: config.botToken,
		allowedUserIds: config.allowedUserIds,
		workdir: config.workdir,
		thinkingLevel: selected.thinkingLevel,
		apiRoot: config.telegramApiRoot,
		models,
		staffStopTimeoutMs,
		...optional({
			stt,
			port: deps.port,
			onFatal: deps.onFatal,
			limits: deps.limits,
		}),
	});
	const registry = createRegistry();
	const images = await imageProcessor(log);
	registry.install(createWorkspaceTools({ env: buildSafeEnv(deps.shellEnv ?? process.env), ...optional({ images }) }));
	// Images in any tool result (MCP tools, plugins) are fitted to the model before they are stored.
	if (images !== undefined) registry.install(createFitImagesExtension(images));
	registry.install(
		createPromptExtension({
			instructionsPath: config.instructionsPath,
			rich: config.telegramRich === "auto",
			choicesGuide: () => hooks.choicesGuide(),
		}),
	);
	registry.install(createEmptyAnswerExtension());
	registry.install(channel.extension);
	const startLanes = prepareLanes(env, registry, { piWorkdir: config.workdir, log, activity: laneBot.activity });
	registry.install(defineExtension({ name: "lane-bot", tasks: [laneBot.task, laneBot.activity.task] }));
	registry.install(
		createMainModelFallbackExtension(
			config,
			models,
			() => harness,
			(id, context) => hooks.chatModel(id, context),
		),
	);
	const snapshot = registry.snapshot();
	const names = [...snapshot.installed(), ...snapshot.tools().map((entry) => entry.tool)].map((x) => x.name);
	const taken = new Set([...names, ...snapshot.sections().map((entry) => `section:${entry.section.key}`)]);
	let harness: Harness;
	const harnessReady: ((ready: Harness) => void)[] = [];
	const base = {
		telegram: {
			port: () => channel.port,
			rich: channel.rich,
			canNotify: (chatId: number) => config.allowedUserIds.includes(chatId),
		},
		cancelReminder: (conversationId: ConversationId, id: string, context: Context) =>
			cancelReminderTask(harness, conversationId, id, context),
		env,
		workdir: config.workdir,
		dataDir: config.dataDir,
		log,
		models,
		configuredModel: configured,
		now,
		channel: (registered: Parameters<ChannelHookSet["register"]>[0]) => hooks.register(registered),
		onHarness: (ready: (opened: Harness) => void) => harnessReady.push(ready),
	};
	const plugins = await loadPlugins(config.plugins, base, taken, (extension) => registry.install(extension));
	const database = join(config.dataDir, DATABASE_FILE);
	let usage: Awaited<ReturnType<typeof openRequestUsage>> | undefined;
	const failed = async (error: unknown): Promise<never> => {
		usage?.close();
		usage = undefined;
		await plugins.close();
		throw error;
	};
	usage = await openRequestUsage(config.dataDir, models, log).catch(failed);
	const storage = await openNodeSqliteStorage(database).catch(failed);
	await makePrivate([database, `${database}-wal`, `${database}-shm`]).catch(failed);
	harness = await Harness.open(
		storage,
		{
			models: usage.models,
			registry,
			settings: createSettings({ ...optional({ contextCap: config.contextCap }), models: models.getModels() }),
			env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? config.workdir }),
			onReport: (report) => log.warn("harness_report", { kind: report.kind, error: errorSummary(report.error) }),
			...optional({ now: deps.now }),
		},
		BG,
	).catch(failed);
	void harness.closed.then(() => {
		usage?.close();
		usage = undefined;
	});
	notifyHarnessReady(harnessReady.splice(0), harness, log);
	await checkTasks(harness).catch(failed);
	const lanes = startLanes({
		harness,
		storage,
		registry,
		log,
		config,
		now: deps.now,
		stopTimeoutMs: staffStopTimeoutMs,
		defaults,
	});
	if (lanes !== undefined) await lanes.prepareOnOpen(BG).catch(failed);
	return { harness, models, channel, config, plugins, ...optional({ lanes, laneBot: laneBot.open(harness, lanes) }) };
}

/** Give plugins the opened Harness; one failing listener must not stop the agent. */
function notifyHarnessReady(ready: readonly ((harness: Harness) => void)[], harness: Harness, log: Logger): void {
	for (const listener of ready) {
		try {
			listener(harness);
		} catch (error) {
			log.warn("plugin_problem", { plugin: "harness-ready", reason: errorSummary(error) });
		}
	}
}

/** pi-durable's Photon image processor (WebAssembly, in a worker thread), or undefined when it cannot load. */
async function imageProcessor(log: Logger): Promise<ImageProcessor | undefined> {
	try {
		return await createNodePhotonImages();
	} catch (error) {
		log.warn("image_processor_unavailable", { error: errorSummary(error) });
		return undefined;
	}
}

function optional<T extends Record<string, unknown>>(values: T): Partial<T> {
	return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as Partial<T>;
}

async function defaultModels(config: Config, authContext: AuthContext | undefined): Promise<MutableModels> {
	const credentials = new FileCredentialStore(config.authFile);
	return createAgentModels({ provider: config.provider, credentials, ...optional({ authContext }) });
}

function sttFor(config: Config): Stt | undefined {
	const deepgram =
		config.deepgramApiKey === undefined
			? undefined
			: createDeepgramStt(config.deepgramApiKey, fetch, deepgramEndpoint(config.deepgramModel));
	const openaiKey = config.openaiSttApiKey ?? readKeyFile(config.openaiSttKeyFile);
	if (openaiKey === undefined) return deepgram;
	const openai = createOpenAiStt(openaiKey, {
		...(config.openaiSttModel === undefined ? {} : { model: config.openaiSttModel }),
		...(config.sttLanguage === undefined ? {} : { language: config.sttLanguage }),
	});
	return withFallback(openai, deepgram);
}

/** A key file's trimmed content, or undefined when it is unset, missing or empty. */
function readKeyFile(path: string | undefined): string | undefined {
	if (path === undefined) return undefined;
	try {
		const key = readFileSync(path, "utf8").trim();
		return key === "" ? undefined : key;
	} catch {
		return undefined;
	}
}

/** Refuse to run when unfinished tasks have no registered definition: they would stay blocked forever. */
async function checkTasks(harness: Harness): Promise<void> {
	const inspection = await harness.inspect(BG);
	const blocked = inspection.tasks.filter((task) => task.state.kind === "blocked").map((task) => task.record.kind);
	if (blocked.length === 0) return;
	await harness.close(BG);
	throw new StartupError(`unfinished tasks without a definition: ${[...new Set(blocked)].join(", ")}`, 1);
}

/** Problems reading `PI_TEXTS`, logged once at startup; the defaults stay in force. */
function warnTextsProblems(log: Logger): void {
	for (const problem of textsProblems()) log.warn("texts_setting_invalid", { problem });
}
