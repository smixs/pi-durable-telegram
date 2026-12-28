import type { Context } from "@earendil-works/chord/context";
import { getSupportedThinkingLevels, type ModelThinkingLevel, type MutableModels } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import {
	AgentDoc,
	type ConversationId,
	configure,
	defineExtension,
	GenerationTask,
	type Harness,
	type HookApi,
	hook,
} from "@earendil-works/pi-durable";
import { ChatMap } from "../channel/docs.ts";
import type { ChatModelChoice } from "../channel/hooks.ts";
import { type Config, THINKING_LEVELS } from "../config/schema.ts";
import { loadProvider } from "./providers.ts";

type Candidate = { provider: string; modelId: string; thinkingLevel: ModelThinkingLevel };

function chain(primary: Candidate, specs: readonly string[]) {
	const out = [primary];
	for (const spec of specs) {
		const slash = spec.indexOf("/");
		if (slash <= 0) continue;
		const provider = spec.slice(0, slash);
		const rest = spec.slice(slash + 1);
		const at = rest.lastIndexOf("@");
		const level = THINKING_LEVELS.find((x) => at > 0 && x === rest.slice(at + 1));
		const modelId = level ? rest.slice(0, at) : rest;
		if (modelId && !out.some((c) => c.provider === provider && c.modelId === modelId))
			out.push({ provider, modelId, thinkingLevel: level ?? primary.thinkingLevel });
	}
	return out;
}

export function mainCandidates(config: Config) {
	return chain(
		{ provider: config.provider, modelId: config.modelId, thinkingLevel: config.thinkingLevel },
		config.fallbackModels ?? [],
	);
}

async function available(models: MutableModels, { provider, modelId, thinkingLevel }: Candidate) {
	if (!models.getModels(provider).length) {
		const found = await loadProvider(provider);
		if (!found) return;
		models.setProvider(found);
	}
	const model = models.getModel(provider, modelId);
	if (!model) return;
	const supported = model.reasoning ? getSupportedThinkingLevels(model) : ["off"];
	if (!supported.includes(thinkingLevel) || !(await models.checkAuth(provider))) return;
	return { model: { provider, modelId }, thinkingLevel };
}

function candidateOf(choice: ChatModelChoice): Candidate {
	return { provider: choice.model.provider, modelId: choice.model.modelId, thinkingLevel: choice.thinkingLevel };
}

export async function selectAvailableModel(
	models: MutableModels,
	candidates: Candidate[],
	failed: Set<string> = new Set(),
) {
	for (const candidate of candidates) {
		if (failed.has(`${candidate.provider}/${candidate.modelId}`)) continue;
		const selected = await available(models, candidate).catch(() => undefined);
		if (selected) return selected;
	}
	return undefined;
}

/** The durable task owns both the input and delivery. Only change its next model. */
export function createMainModelFallbackExtension(
	config: Config,
	models: MutableModels,
	harness: () => Harness,
	chatModel?: (conversationId: ConversationId, context: Context) => Promise<ChatModelChoice | undefined>,
) {
	const main = mainCandidates(config);
	const runs = new Map<number, { id: number; failed: Set<string> }>();
	function exclusions(api: HookApi, failure?: string) {
		const id = api.conversationId;
		let run = runs.get(id);
		if (!run || run.id !== api.taskId) {
			run = { id: api.taskId, failed: new Set() };
			runs.set(id, run);
		}
		if (failure) run.failed.add(failure);
		return run;
	}
	async function select(api: HookApi, context: Context, failure?: string) {
		const id = api.conversationId;
		if (!(await isChatConversation(api, id, context))) return;
		const candidates = await candidatesFor(id, context);
		if (candidates.length === 0) return;
		const run = exclusions(api, failure);
		const selected = await selectAvailableModel(models, candidates, run.failed);
		if (!selected || (await alreadySelected(api, id, selected, context))) return;
		await harness().commit((tx) => configure(tx, id, selected), context);
	}

	async function isChatConversation(api: HookApi, id: ConversationId, context: Context): Promise<boolean> {
		const chats = (await api.snapshot(ChatMap, context))?.chats ?? {};
		return Object.values(chats).includes(id);
	}

	async function candidatesFor(id: ConversationId, context: Context): Promise<Candidate[]> {
		const choice = await chatModel?.(id, context);
		if (choice === undefined) return main.length < 2 ? [] : main;
		// Without a configured chain a choice never falls back to another model.
		return config.fallbackModels?.length ? [candidateOf(choice), ...main] : [candidateOf(choice)];
	}

	async function alreadySelected(
		api: HookApi,
		id: ConversationId,
		selected: { model: { provider: string; modelId: string }; thinkingLevel: ModelThinkingLevel },
		context: Context,
	): Promise<boolean> {
		const current = await api.snapshot(AgentDoc, id, context);
		return (
			current?.model?.provider === selected.model.provider &&
			current.model.modelId === selected.model.modelId &&
			current.thinkingLevel === selected.thinkingLevel
		);
	}
	return defineExtension({
		name: "model-fallback",
		hooks: [
			hook(GenerationTask, {
				beforeRequest: async (_request, api, context) => {
					await select(api, context);
					return undefined;
				},
				afterResponse: async (message, api, context) => {
					if (message.stopReason === "error" && !isContextOverflow(message))
						await select(api, context, `${message.provider}/${message.model}`);
				},
			}),
		],
	});
}
