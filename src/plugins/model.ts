import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { getSupportedThinkingLevels, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { type ConversationId, configure, defineDoc, defineExtension, type Harness } from "@earendil-works/pi-durable";
import { loadProvider } from "../agent/providers.ts";
import type { ChannelCommandContext, ChatModelChoice as ChosenModel } from "../channel/hooks.ts";
import { THINKING_LEVELS } from "../config/schema.ts";
import { escapeAttribute, escapeHtml } from "../format/escape.ts";
import type { PluginContext } from "./load.ts";

export type ModelChoice = {
	readonly label: string;
	readonly provider: string;
	readonly modelId: string;
	readonly thinkingLevel: ModelThinkingLevel;
};

type StoredChoice = { provider: string; modelId: string; thinkingLevel: ModelThinkingLevel };

/** The chat's own model choice. Conversation state is not transcript state, so /new keeps it. */
export const ChatModelChoice = defineDoc<{ choice?: StoredChoice }>({
	kind: "tg.model-choice",
	version: 1,
	checkpointWhen: () => false,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
});

type Parsed = { readonly choices: ModelChoice[]; readonly problems: readonly string[] };

/** Parse `PI_MODEL_CHOICES`: comma-separated `[Label=]provider/model[@thinking]` items. */
export function parseModelChoices(value: string | undefined, fallbackThinking: ModelThinkingLevel): Parsed {
	const problems: string[] = [];
	const choices: ModelChoice[] = [];
	const items = (value ?? "").split(",").map((part) => part.trim());
	for (const [index, item] of items.entries()) {
		if (item === "") continue;
		const parsed = parseItem(item, fallbackThinking);
		if (typeof parsed === "string") {
			problems.push(`#${index + 1}: ${parsed}`);
			continue;
		}
		const clash = addChoice(choices, parsed);
		if (clash !== undefined) problems.push(`#${index + 1}: ${clash}`);
	}
	return { choices, problems };
}

/** What `/model` reads as a button's data, so a label of these shapes could never be selected. */
const DEFAULT_CODE = /^default(?::[a-f0-9]{8})?$/i;
const CHOICE_CODE = /^(\d+):([a-f0-9]{8})$/;

/** Adds the choice unless it repeats one; answers why its label cannot be used. */
function addChoice(choices: ModelChoice[], added: ModelChoice): string | undefined {
	if (choices.some((choice) => sameChoice(choice, added))) return undefined;
	if (added.label.toLowerCase() === "default") return 'the label "default" is reserved';
	if (DEFAULT_CODE.test(added.label) || CHOICE_CODE.test(added.label)) return "the label looks like a button code";
	if (choices.some((choice) => choice.label === added.label)) return "the label is already used";
	choices.push(added);
	return undefined;
}

function parseItem(item: string, fallbackThinking: ModelThinkingLevel): ModelChoice | string {
	const equal = item.indexOf("=");
	const label = equal < 0 ? "" : item.slice(0, equal).trim();
	const spec = (equal < 0 ? item : item.slice(equal + 1)).trim();
	if (equal >= 0 && label === "") return "the label is empty";
	if (/[\r\n]/.test(label)) return "the label must be one line";
	const parsed = parseSpec(spec);
	if (typeof parsed === "string") return parsed;
	// An unlabelled item is named as written, so one model at two thinking levels stays selectable.
	return { label: label || spec, ...parsed, thinkingLevel: parsed.thinkingLevel ?? fallbackThinking };
}

/** The same provider/model[@thinking] split as fallback chains; an unknown @suffix stays part of the model id. */
function parseSpec(
	spec: string,
): { provider: string; modelId: string; thinkingLevel: ModelThinkingLevel | undefined } | string {
	if (/\s/.test(spec)) return "provider/model must not contain whitespace";
	const slash = spec.indexOf("/");
	if (slash <= 0) return "expected provider/model";
	const provider = spec.slice(0, slash);
	if (!/^[a-z0-9][a-z0-9-]*$/.test(provider)) return "the provider id is invalid";
	const rest = spec.slice(slash + 1);
	const at = rest.lastIndexOf("@");
	const level = THINKING_LEVELS.find((each) => at > 0 && each === rest.slice(at + 1));
	const modelId = level === undefined ? rest : rest.slice(0, at);
	if (modelId === "") return "the model id is empty";
	return { provider, modelId, thinkingLevel: level };
}

function sameChoice(a: StoredChoice, b: StoredChoice): boolean {
	return a.provider === b.provider && a.modelId === b.modelId && a.thinkingLevel === b.thinkingLevel;
}

function ref(choice: StoredChoice) {
	return { provider: choice.provider, modelId: choice.modelId };
}

function choicesHash(choices: readonly ModelChoice[]): string {
	const canonical = choices.map((choice) => `${choice.provider}/${choice.modelId}@${choice.thinkingLevel}`).join("\n");
	return createHash("sha256").update(canonical).digest("hex").slice(0, 8);
}

type Availability = { readonly ok: true } | { readonly ok: false; readonly reason: string };

async function availability(ctx: PluginContext, choice: ModelChoice): Promise<Availability> {
	const model = ctx.models.getModel(choice.provider, choice.modelId);
	if (model === undefined) return { ok: false, reason: "unknown model" };
	const supported = model.reasoning ? getSupportedThinkingLevels(model) : (["off"] as ModelThinkingLevel[]);
	if (!supported.includes(choice.thinkingLevel)) return { ok: false, reason: "thinking level not supported" };
	const auth = await ctx.models.checkAuth(choice.provider).catch(() => undefined);
	if (auth === undefined)
		return { ok: false, reason: `not logged in: run \`pi-durable-telegram login ${choice.provider}\`` };
	return { ok: true };
}

async function registerProviders(ctx: PluginContext, choices: readonly ModelChoice[]): Promise<void> {
	for (const provider of [...new Set(choices.map((choice) => choice.provider))]) {
		if (ctx.models.getProvider(provider) !== undefined) continue;
		const found = await loadProvider(provider).catch(() => undefined);
		if (found !== undefined) ctx.models.setProvider(found);
	}
}

type Runtime = {
	readonly ctx: PluginContext;
	readonly choices: readonly ModelChoice[];
	readonly hash: string;
	readonly harness: () => Harness | undefined;
};

async function storedChoice(runtime: Runtime, command: ChannelCommandContext): Promise<StoredChoice | undefined> {
	const harness = runtime.harness();
	if (harness === undefined) return undefined;
	return (await harness.snapshot(ChatModelChoice, command.conversation.id, BG))?.choice;
}

async function availableChoices(runtime: Runtime): Promise<(ModelChoice & { reason?: string })[]> {
	return Promise.all(
		runtime.choices.map(async (choice) => {
			const state = await availability(runtime.ctx, choice);
			return state.ok ? choice : { ...choice, reason: state.reason };
		}),
	);
}

function richMenu(
	current: { provider: string; modelId: string; thinkingLevel: ModelThinkingLevel },
	choices: readonly (ModelChoice & { reason?: string })[],
	custom: StoredChoice | undefined,
	hash: string,
): string {
	const rows = choices.map((choice, index) => richChoiceButton(choice, index, current, hash));
	const chosen = custom === undefined;
	const data = escapeAttribute(`/model default:${hash}`);
	const defaultButton = chosen
		? '<tg-button type="disabled" style="success">✅ Default</tg-button>'
		: `<tg-button type="callback_data" data="${data}">Default</tg-button>`;
	return [
		`Current model: ${escapeHtml(`${current.provider}/${current.modelId}`)} (thinking ${escapeHtml(current.thinkingLevel)})`,
		"",
		"Choose a model for this chat:",
		...rows.map((row) => `<tg-button-row>${row}</tg-button-row>`),
		`<tg-button-row>${defaultButton}</tg-button-row>`,
	].join("\n");
}

function richChoiceButton(
	choice: ModelChoice & { reason?: string },
	index: number,
	current: { provider: string; modelId: string; thinkingLevel: ModelThinkingLevel },
	hash: string,
): string {
	const label = escapeHtml(choice.label);
	if (choice.reason !== undefined)
		return `<tg-button type="disabled">${label} — ${escapeHtml(choice.reason)}</tg-button>`;
	if (sameChoice(choice, current)) return `<tg-button type="disabled" style="success">✅ ${label}</tg-button>`;
	const data = escapeAttribute(`/model ${index}:${hash}`);
	return `<tg-button type="callback_data" data="${data}">${label}</tg-button>`;
}

function plainMenu(
	current: { provider: string; modelId: string; thinkingLevel: ModelThinkingLevel },
	choices: readonly (ModelChoice & { reason?: string })[],
	custom: StoredChoice | undefined,
): string {
	const lines = choices.map((choice) => {
		const mark = sameChoice(choice, current) ? " (current)" : "";
		const reason = choice.reason === undefined ? "" : ` — unavailable: ${choice.reason}`;
		return `/model ${choice.label} — ${choice.provider}/${choice.modelId}@${choice.thinkingLevel}${mark}${reason}`;
	});
	return [
		`Current model: ${current.provider}/${current.modelId} (thinking ${current.thinkingLevel})`,
		custom === undefined ? "This chat uses the configured default." : "This chat has its own model choice.",
		"",
		"Choose with one of these commands:",
		...lines,
		"/model default — use the configured model",
	].join("\n");
}

async function showMenu(runtime: Runtime, command: ChannelCommandContext): Promise<void> {
	const agent = await command.conversation.agent(BG);
	const configured = command.configuredModel;
	const current = {
		provider: agent.model?.provider ?? configured.model.provider,
		modelId: agent.model?.modelId ?? configured.model.modelId,
		thinkingLevel: agent.thinkingLevel ?? configured.thinkingLevel,
	};
	const custom = await storedChoice(runtime, command);
	const choices = await availableChoices(runtime);
	const text = runtime.ctx.telegram.rich
		? richMenu(current, choices, custom, runtime.hash)
		: plainMenu(current, choices, custom);
	await command.reply(text);
}

type Selection = { readonly choice?: ModelChoice; readonly error?: string };

function selectionFromArgs(args: string, runtime: Runtime, fallbackThinking: ModelThinkingLevel): Selection {
	const text = args.trim();
	if (text === "") return { error: "missing" };
	if (DEFAULT_CODE.test(text)) return defaultSelection(text, runtime.hash);
	const encoded = CHOICE_CODE.exec(text);
	if (encoded !== null) return indexedSelection(encoded, runtime);
	const byLabel = runtime.choices.find((choice) => choice.label === text);
	if (byLabel !== undefined) return { choice: byLabel };
	return selectionFromSpec(text, runtime.choices, fallbackThinking);
}

/** A typed `provider/model[@thinking]`; without a level, the configured one, else the only listed one. */
function selectionFromSpec(text: string, choices: readonly ModelChoice[], fallback: ModelThinkingLevel): Selection {
	const unknown = { error: `unknown choice ${JSON.stringify(text)}; send /model for the list` };
	const spec = parseSpec(text);
	if (typeof spec === "string") return unknown;
	const thinkingLevel = spec.thinkingLevel ?? fallback;
	const exact = choices.find((choice) => sameChoice(choice, { ...spec, thinkingLevel }));
	if (exact !== undefined) return { choice: exact };
	if (spec.thinkingLevel !== undefined) return unknown;
	const listed = choices.filter((choice) => choice.provider === spec.provider && choice.modelId === spec.modelId);
	if (listed.length > 1) return { error: `several choices use ${text}; send a label or add @thinking` };
	return listed[0] === undefined ? unknown : { choice: listed[0] };
}

function defaultSelection(text: string, hash: string): Selection {
	const given = text.includes(":") ? text.slice(text.indexOf(":") + 1) : hash;
	return given === hash ? {} : { error: "these buttons are outdated; send /model again" };
}

function indexedSelection(encoded: RegExpExecArray, runtime: Runtime): Selection {
	if (encoded[2] !== runtime.hash) return { error: "these buttons are outdated; send /model again" };
	const choice = runtime.choices[Number(encoded[1])];
	return choice === undefined ? { error: "this button is outdated; send /model again" } : { choice };
}

type Target = { readonly target: ChosenModel; readonly note: string };

/**
 * `default` is the configured model. While that one is unavailable the chat takes the startup model: pi-durable fails a
 * request for a model missing from the catalog before the fallback chain can act.
 */
async function defaultTarget(runtime: Runtime, command: ChannelCommandContext): Promise<Target> {
	const { model, thinkingLevel } = command.configuredModel;
	const state = await availability(runtime.ctx, { label: "default", ...model, thinkingLevel });
	if (state.ok) return { target: command.configuredModel, note: "" };
	const note = ` ${model.provider}/${model.modelId} is unavailable (${state.reason}), so the startup model runs for now.`;
	return { target: command.startupModel, note };
}

async function applySelection(runtime: Runtime, command: ChannelCommandContext, selection: Selection): Promise<void> {
	if (selection.error !== undefined) {
		await command.reply(selection.error === "missing" ? "Send /model for the list." : selection.error);
		return;
	}
	if (selection.choice !== undefined) {
		const state = await availability(runtime.ctx, selection.choice);
		if (!state.ok) {
			await command.reply(`Cannot use ${selection.choice.label}: ${state.reason}.`);
			return;
		}
	}
	const { target, note } =
		selection.choice === undefined
			? await defaultTarget(runtime, command)
			: { target: { model: ref(selection.choice), thinkingLevel: selection.choice.thinkingLevel }, note: "" };
	await command.conversation.commit(async (tx) => {
		await configure(tx, command.conversation.id, target);
		const doc = await tx.doc(ChatModelChoice, command.conversation.id);
		if (selection.choice === undefined) delete doc.choice;
		else doc.choice = { ...ref(selection.choice), thinkingLevel: selection.choice.thinkingLevel };
	}, BG);
	const what = selection.choice === undefined ? "the configured default" : selection.choice.label;
	await command.reply(
		`This chat now uses ${what} (${target.model.provider}/${target.model.modelId}, thinking ${target.thinkingLevel}). It applies from the next model request.${note}`,
	);
}

async function runModelCommand(runtime: Runtime, command: ChannelCommandContext): Promise<void> {
	if (command.args.trim() === "") return showMenu(runtime, command);
	const fallbackThinking = command.configuredModel.thinkingLevel;
	await applySelection(runtime, command, selectionFromArgs(command.args, runtime, fallbackThinking));
}

async function hookChoice(runtime: Runtime, conversationId: ConversationId): Promise<StoredChoice | undefined> {
	const harness = runtime.harness();
	if (harness === undefined) return undefined;
	const stored = (await harness.snapshot(ChatModelChoice, conversationId, BG))?.choice;
	if (stored === undefined) return undefined;
	const choice = runtime.choices.find((each) => sameChoice(each, stored));
	if (choice === undefined || !(await availability(runtime.ctx, choice)).ok) return undefined;
	return { ...stored };
}

export default async function modelPlugin(ctx: PluginContext) {
	const parsed = parseModelChoices(ctx.env.PI_MODEL_CHOICES, ctx.configuredModel.thinkingLevel);
	for (const problem of parsed.problems) ctx.problem(`PI_MODEL_CHOICES item ${problem}`);
	if ((ctx.env.PI_MODEL_CHOICES ?? "").trim() === "")
		throw new Error("PI_MODEL_CHOICES is empty; list [Label=]provider/model[@thinking] items to use the model plugin");
	if (parsed.choices.length === 0) throw new Error("PI_MODEL_CHOICES has no usable provider/model item");
	await registerProviders(ctx, parsed.choices);
	let harness: Harness | undefined;
	ctx.onHarness((opened) => {
		harness = opened;
	});
	const runtime: Runtime = { ctx, choices: parsed.choices, hash: choicesHash(parsed.choices), harness: () => harness };
	ctx.channel({
		commands: [
			{
				command: "model",
				description: "Choose this chat's model",
				run: (command) => runModelCommand(runtime, command),
			},
		],
		chatModel: async (conversationId) => {
			const choice = await hookChoice(runtime, conversationId);
			return choice === undefined ? undefined : { model: ref(choice), thinkingLevel: choice.thinkingLevel };
		},
	});
	return defineExtension({ name: "model" });
}
