import type { Context } from "@earendil-works/chord/context";
import {
	defineExtension,
	defineTool,
	type Extension,
	type SignalState,
	type ToolExecutionApi,
	type ToolExecutionResult,
	type ToolPark,
} from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { APPROVAL_KEY, ApprovalDecision, ApprovalPending, approvalData } from "../channel/approval.ts";
import { type ChatAddress, ChatInfo, topic } from "../channel/docs.ts";
import { escapeHtml } from "../format/escape.ts";
import { errorSummary } from "../runtime/log.ts";
import type { TelegramPort } from "../telegram/port.ts";
import type { PluginContext } from "./load.ts";

export const DEFAULT_APPROVAL_MINUTES = 60;
const LABEL_BYTES = 40;

type Settings = { readonly port: () => TelegramPort; readonly rich: boolean; readonly timeoutMs: number };
type Ctx = Pick<PluginContext, "env" | "problem" | "log">;

function parseMinutes(ctx: Ctx): number {
	const raw = ctx.env.PI_APPROVAL_TIMEOUT_MINUTES?.trim();
	if (!raw) return DEFAULT_APPROVAL_MINUTES;
	if (/^[1-9]\d{0,4}$/.test(raw)) return Number(raw);
	ctx.problem(`PI_APPROVAL_TIMEOUT_MINUTES=${raw} is not a whole number of minutes; using ${DEFAULT_APPROVAL_MINUTES}`);
	return DEFAULT_APPROVAL_MINUTES;
}

/** A short button label: attribute-safe, at most `LABEL_BYTES` bytes. */
function label(text: string | undefined, fallback: string): string {
	const clean = (text ?? "").replace(/[<>"&\n]/g, " ").trim() || fallback;
	let out = clean;
	while (Buffer.byteLength(out) > LABEL_BYTES) out = out.slice(0, -1);
	return out;
}

/** The question with two callback buttons (rich mode), or with a line asking for a typed answer (HTML mode). */
export function approvalMessage(
	question: string,
	taskId: number,
	labels: { approve: string; deny: string },
	rich: boolean,
): string {
	if (!rich)
		return `${escapeHtml(question)}\n\n<i>Reply in a message: ${escapeHtml(labels.approve)} or ${escapeHtml(labels.deny)}.</i>`;
	const button = (allow: boolean, text: string) =>
		`<tg-button type="callback_data" data="${approvalData(taskId as never, allow)}">${text}</tg-button>`;
	return `${question}\n\n<tg-button-row>${button(true, labels.approve)}${button(false, labels.deny)}</tg-button-row>`;
}

function text(value: string) {
	return { output: [{ type: "text" as const, text: value }] };
}

async function chatOf(api: ToolExecutionApi, context: Context): Promise<ChatAddress> {
	return (await api.snapshot(ChatInfo, api.conversationId, context)) ?? { chatId: 0 };
}

/** Drop the gate from the conversation's pending list and say how it ended under the question; never throws. */
async function close(api: ToolExecutionApi, settings: Settings, context: Context, note: string): Promise<void> {
	let pending: { messageId?: number; markdown?: string } | undefined;
	await api.commit(async (tx) => {
		const doc = await tx.doc(ApprovalPending, api.conversationId);
		const item = doc.items[String(api.taskId)];
		// Copy out of the document: its objects are unusable once the commit settles.
		if (item !== undefined) pending = { ...item };
		delete doc.items[String(api.taskId)];
	}, context);
	if (pending?.messageId === undefined || pending.markdown === undefined) return;
	const question = pending.markdown.split("\n\n")[0] ?? "";
	const body = settings.rich ? `${question}\n\n_${note}_` : `${question}\n\n<i>${escapeHtml(note)}</i>`;
	const { chatId } = await chatOf(api, context);
	await settings
		.port()
		.editMessageText(chatId, pending.messageId, body, settings.rich ? { rich: true } : { html: true })
		.catch(() => undefined);
}

type Labels = { approve: string; deny: string };

/** The woken call: how the gate ended, as the tool's result, with the question marked accordingly. */
async function decided(
	state: SignalState<{ allow: boolean; text?: string }>,
	labels: Labels,
	minutes: number,
	api: ToolExecutionApi,
	settings: Settings,
	context: Context,
) {
	if (state.kind === "expired") {
		await close(api, settings, context, "⌛ no answer in time");
		return text(`expired: no answer within ${minutes} minutes. Do not take the step; ask again if needed.`);
	}
	const { allow, text: typed } = state.value;
	if (typed !== undefined) {
		await close(api, settings, context, "✍ answered in a message");
		return text(`no tap: the owner wrote instead: «${typed}». Take the step only if this clearly approves it.`);
	}
	await close(api, settings, context, allow ? `✅ ${labels.approve}` : `❌ ${labels.deny}`);
	return text(allow ? `approved: the owner tapped «${labels.approve}».` : `denied: the owner tapped «${labels.deny}».`);
}

/**
 * First pass, or a rerun before the park was stored: one question per call and one deadline, kept in
 * `ApprovalPending`; then park on the decision signal until the deadline.
 */
async function ask(
	question: string,
	labels: Labels,
	api: ToolExecutionApi,
	settings: Settings,
	log: Ctx["log"],
	context: Context,
): Promise<ToolExecutionResult | ToolPark> {
	const chat = await chatOf(api, context);
	if (chat.chatId === 0) return { ...text("No Telegram chat is bound to this conversation."), isError: true };
	let until = api.now() + settings.timeoutMs;
	let asked = false;
	await api.commit(async (tx) => {
		const doc = await tx.doc(ApprovalPending, api.conversationId);
		const existing = doc.items[String(api.taskId)];
		if (existing !== undefined) {
			until = existing.until;
			asked = existing.messageId !== undefined;
		} else doc.items[String(api.taskId)] = { until };
	}, context);
	if (!asked && !(await send(chat, question, labels, until, api, settings, log, context))) {
		return { ...text("error: the question could not be sent to Telegram; do not take the step."), isError: true };
	}
	return { kind: "sleep", until, signals: [ApprovalDecision.key(APPROVAL_KEY)] };
}

/** Send the question and remember its message; false (and nothing pending) when Telegram refused it. */
async function send(
	{ chatId, threadId }: ChatAddress,
	question: string,
	labels: Labels,
	until: number,
	api: ToolExecutionApi,
	settings: Settings,
	log: Ctx["log"],
	context: Context,
): Promise<boolean> {
	const markdown = approvalMessage(question, Number(api.taskId), labels, settings.rich);
	try {
		const options = { ...topic(threadId), ...(settings.rich ? { rich: true } : { html: true }) };
		const messageId = await settings.port().sendMessage(chatId, markdown, options);
		await api.commit(async (tx) => {
			(await tx.doc(ApprovalPending, api.conversationId)).items[String(api.taskId)] = { until, messageId, markdown };
		}, context);
		return true;
	} catch (error) {
		log.warn("approval_send_failed", { chat: chatId, error: errorSummary(error) });
		await api.commit(async (tx) => {
			delete (await tx.doc(ApprovalPending, api.conversationId)).items[String(api.taskId)];
		}, context);
		return false;
	}
}

export function createApprovalExtension(settings: Settings, log: Ctx["log"]): Extension {
	const minutes = Math.round(settings.timeoutMs / 60_000);
	return defineExtension({
		name: "approval",
		tools: [
			defineTool({
				name: "ask_approval",
				description:
					"Ask the owner to approve one risky step (deleting data, spending money, writing to people, deploying) " +
					"before you take it. Shows the question with two buttons and waits for a tap without blocking the " +
					`service; after ${minutes} minutes without an answer it reports expired. Returns approved, denied, ` +
					"expired, or the owner's typed reply. Take the step only after approved.",
				parameters: obj({
					question: str({ minLength: 1, description: "What exactly will happen if approved, in the owner's language" }),
					approve_label: opt(str({ description: "Approve button, one or two words; default Approve" })),
					deny_label: opt(str({ description: "Deny button, one or two words; default Deny" })),
				}),
				replay: "safe",
				execute: async ({ question, approve_label, deny_label }, api, context) => {
					const labels = { approve: label(approve_label, "Approve"), deny: label(deny_label, "Deny") };
					const state = await api.readSignal(ApprovalDecision, APPROVAL_KEY, context);
					if (state !== undefined) return decided(state, labels, minutes, api, settings, context);
					return ask(question, labels, api, settings, log, context);
				},
				cancel: async (_args, api, context) => {
					await close(api, settings, context, "⏹ stopped");
				},
			}),
		],
	});
}

export default function approvalPlugin(ctx: PluginContext): Extension {
	const timeoutMs = parseMinutes(ctx) * 60_000;
	return createApprovalExtension({ port: ctx.telegram.port, rich: ctx.telegram.rich, timeoutMs }, ctx.log);
}
