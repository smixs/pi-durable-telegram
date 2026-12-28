import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import {
	AgentDoc,
	type ConversationId,
	configure,
	type Harness,
	InboxDoc,
	LiveDoc,
	type Storage,
	type Tx,
	UserEntry,
} from "@earendil-works/pi-durable";
import { StartupError } from "../agent/models.ts";
import type { AgentDefaults } from "../channel/conversations.ts";
import { ChatInfo, ChatMap, chatKey } from "../channel/docs.ts";
import { admitIn } from "../channel/intake.ts";
import { DELIVER_TASK, type DeliverTask } from "../delivery/task.ts";
import type { Logger } from "../runtime/log.ts";
import { staffName, text as uiText } from "../runtime/texts.ts";
import {
	assertExternalIdAllowed,
	authorizeProducer,
	LaneAuthError,
	LaneConflictError,
	LaneError,
	sameDirectory,
	validateShWorkdir,
} from "./auth.ts";
import {
	BOT_NOTE,
	LaneHelperTask,
	LaneLedger,
	LaneMap,
	LanePosition,
	LaneStaffById,
	LaneSubmissionScope,
} from "./docs.ts";
import {
	type ActionIntentStats,
	DEFAULT_INTENT_RETENTION_MS,
	inputScopeKey,
	measureActionIntents,
	pruneCompletedActionIntents as pruneIntents,
} from "./intent.ts";
import {
	type FactoryRoutes,
	type Lane,
	mergeRegistry,
	registered,
	registryProblems,
	route,
	STUCK_CLASS,
} from "./route.ts";
import {
	listLiveStaffHelpers,
	type StopStaffOptions,
	type StopStaffResult,
	stopStaffRun,
	stopWaitTimeoutMsFromEnv,
} from "./stop.ts";

export { LaneAuthError, LaneConflictError, LaneError } from "./auth.ts";
export type { ActionIntentStats } from "./intent.ts";
export type { StopStaffResult } from "./stop.ts";

/**
 * Lanes (ARCH-MSG-1203): machine inputs enter through `pi-intake` (a local Unix socket), not Telegram.
 * Every external request is authenticated against a per-source 0600 token file before its passport is checked.
 * One commit checks the id in the engine-wide ledger, admits the input to its lane and moves the source position;
 * the reply goes out only after that commit. The staff lane `sh` is an ownerless conversation with no Telegram port
 * and its own dedicated working directory (`PI_LANES_SH_WORKDIR`), so nothing it says reaches a chat (quiet lane, Д4).
 */
export type LanesOptions = {
	readonly harness: Harness;
	/** Backing durable storage (used for intent metrics and safe pruning of provably completed inputs). */
	readonly storage?: Storage;
	/** The registry the harness was opened with: `tg.deliver` comes from it. */
	readonly registry: { snapshot(): { task(name: string): unknown } };
	readonly log: Logger;
	readonly socketPath: string;
	/** JSON file `{ "allow": ["infra.*", ...], "producers": { "<src>": { "tokenFile": "..." } } }`, read on every admit. */
	readonly allowPath: string;
	/** Optional separate JSON file for producer-to-source credentials (`PI_LANES_PRODUCERS`). */
	readonly producersPath?: string;
	/** The chat (and so the conversation) of the pi lane. */
	readonly piChat: number;
	readonly activity?: boolean;
	/** The service's model for a new staff lane: pi's chat may run a model of its own choice. Default: pi's. */
	readonly defaults?: AgentDefaults;
	/** Dedicated working directory of the staff-lane conversation (required, distinct from pi's workdir). */
	readonly shWorkdir: string;
	/** pi's working directory, used to guarantee the staff lane never shares it. */
	readonly piWorkdir?: string;
	/** Minutes a staff-lane run may take before pi hears the stuck-lane notice. */
	readonly stuckMinutes: number;
	/** Maximum UTF-8 bytes accepted for one newline-delimited socket request (default 2 MiB). */
	readonly maxLineBytes?: number;
	/** Maximum milliseconds to wait for a complete newline-delimited socket request (default 10 s). */
	readonly receiveTimeoutMs?: number;
	/** Minimum age in ms before provably completed `lanes.action-intent` records may be pruned (default 7 days). */
	readonly intentRetentionMs?: number;
	/** Milliseconds `/stop sh` waits for helpers before reporting progress (default 30 s). */
	readonly stopTimeoutMs?: number;
	/** Program that stores the morning summary input (`<bin> in`, text on stdin) before it is routed. */
	readonly morningReleaseBin?: string;
	readonly now?: () => number;
};

export type AdmitRequest = {
	src: string;
	cls: string;
	id: string;
	text: string;
	expectedLane?: Lane;
	token?: string;
	len?: number;
	sha256?: string;
	stream?: string;
	/** The position the sender read before building this page; checked in the admitting commit (compare-and-set). */
	from?: string;
	pos?: string;
};
export type AdmitResult =
	| { status: "admitted" | "known"; lane: Lane }
	/** The stream moved since the sender read it: nothing admitted, re-read the position and rebuild the page. */
	| { status: "stale"; lane: Lane; pos: string };

/** Classes whose sender walks a stream (a client chat): the position travels with every input (W690 п. 3). */
const POSITIONED: ReadonlySet<string> = new Set(["client"]);
const MORNING_SUMMARY_CLASS = "factory.summary_morning";
type RouteConfigFile = {
	allow: Set<string>;
	factoryRoutes: FactoryRoutes | undefined;
	sources?: Readonly<Record<string, readonly string[]>>;
};
const lastGoodRouteConfig = new Map<string, RouteConfigFile>();

/** `lanes.json: sources`: the installation's producers and the classes each may claim. */
function parseSources(raw: unknown): Readonly<Record<string, readonly string[]>> | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "object" || Array.isArray(raw)) throw new LaneError("lanes.json: sources must be an object");
	const sources: Record<string, readonly string[]> = {};
	for (const [src, classes] of Object.entries(raw)) {
		if (!Array.isArray(classes) || !classes.every((cls) => typeof cls === "string" && cls !== ""))
			throw new LaneError(`lanes.json: sources.${src} must be a list of classes`);
		sources[src] = classes;
	}
	const problems = registryProblems(sources);
	if (problems.length > 0) throw new LaneError(`lanes.json: sources: ${problems.join("; ")}`);
	return sources;
}

type RawFactoryRoutes = { default?: unknown; classes?: Record<string, unknown> | null } | null | undefined;

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: ported as it runs on the live install; kept flat to stay comparable
function parseFactoryRoutes(raw: RawFactoryRoutes): FactoryRoutes | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "object" || Array.isArray(raw))
		throw new LaneError("lanes.json: factory_routes must be an object");
	const def = raw.default === undefined ? "sh" : raw.default;
	if (def !== "sh" && def !== "pi") throw new LaneError(`lanes.json: invalid factory_routes.default: ${String(def)}`);
	const classes: Record<string, Lane> = {};
	if (raw.classes !== undefined) {
		if (typeof raw.classes !== "object" || raw.classes === null || Array.isArray(raw.classes))
			throw new LaneError("lanes.json: factory_routes.classes must be an object");
		for (const [cls, lane] of Object.entries(raw.classes)) {
			if (lane !== "sh" && lane !== "pi") throw new LaneError(`lanes.json: invalid lane for ${cls}: ${String(lane)}`);
			classes[cls] = lane;
		}
	}
	return { default: def, classes };
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: ported as it runs on the live install; kept flat to stay comparable
export function readRouteConfig(path: string): RouteConfigFile {
	let rawText: string;
	try {
		rawText = readFileSync(path, "utf8");
	} catch (err) {
		if (err && typeof err === "object" && (err as { code?: unknown }).code === "ENOENT") {
			return { allow: new Set(), factoryRoutes: undefined };
		}
		const cached = lastGoodRouteConfig.get(path);
		if (cached) return cached;
		throw new LaneError(`cannot read lanes config ${path}`);
	}
	try {
		const parsed = JSON.parse(rawText) as { allow?: unknown; factory_routes?: RawFactoryRoutes; sources?: unknown };
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
			throw new LaneError("lanes.json must be a JSON object");
		const allow = new Set(
			Array.isArray(parsed.allow) ? parsed.allow.filter((x): x is string => typeof x === "string") : [],
		);
		const factoryRoutes = parseFactoryRoutes(parsed.factory_routes);
		const sources = parseSources(parsed.sources);
		const cfg: RouteConfigFile = { allow, factoryRoutes, ...(sources === undefined ? {} : { sources }) };
		lastGoodRouteConfig.set(path, cfg);
		return cfg;
	} catch (err) {
		const cached = lastGoodRouteConfig.get(path);
		if (cached) return cached;
		throw err instanceof LaneError ? err : new LaneError(`invalid lanes config ${path}`);
	}
}

export function readAllow(path: string): Set<string> {
	try {
		return readRouteConfig(path).allow;
	} catch {
		return new Set();
	}
}

/** Body check: the length in UTF-8 bytes and the sha256 the sender computed must match what arrived. */
export function checkBody(request: AdmitRequest): void {
	if (typeof request.text !== "string" || request.text.trim() === "") throw new LaneError("empty text");
	const bytes = Buffer.byteLength(request.text, "utf8");
	if (request.len !== undefined && request.len !== bytes) throw new LaneError(`length ${bytes} != ${request.len}`);
	if (request.sha256 !== undefined) {
		const sum = createHash("sha256").update(request.text, "utf8").digest("hex");
		if (sum !== request.sha256) throw new LaneError("sha256 mismatch");
	}
}

function formatLaneInput(request: AdmitRequest, text: string): string {
	const header = [request.src, request.cls, request.id]
		.map((field) =>
			field.replace(/[\r\n\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`),
		)
		.join(" · ");
	return `[${header}]\n${text}`;
}

const DEFAULT_MAX_LINE_BYTES = 2 * 1024 * 1024;
const DEFAULT_RECEIVE_TIMEOUT_MS = 10_000;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
	if (raw === undefined) return fallback;
	const n = Number(raw);
	return Number.isInteger(n) && n > 0 ? n : fallback;
}

export class Lanes {
	readonly #o: LanesOptions;
	#server: Server | undefined;
	#timer: NodeJS.Timeout | undefined;
	#sockets = new Set<Socket>();
	#socketTimers = new Set<NodeJS.Timeout>();
	#runSeen = new Map<number, number>();

	constructor(options: LanesOptions) {
		if (!options.shWorkdir?.trim()) {
			throw new LaneError(`PI_LANES_SH_WORKDIR is required for the ${staffName()} lane`);
		}
		if (options.piWorkdir && sameDirectory(options.shWorkdir, options.piWorkdir)) {
			throw new LaneError("PI_LANES_SH_WORKDIR must differ from PI_WORKDIR");
		}
		this.#o = options;
	}

	get harness(): Harness {
		return this.#o.harness;
	}

	get shWorkdir(): string {
		return this.#o.shWorkdir;
	}

	now(): number {
		return (this.#o.now ?? Date.now)();
	}

	#assertDistinctWorkdir(piCwd: string | null | undefined): string {
		const dir = this.#o.shWorkdir?.trim();
		if (!dir) {
			this.#o.log.error("lanes_sh_workdir_missing", { error: "PI_LANES_SH_WORKDIR is unset" });
			throw new LaneError(`PI_LANES_SH_WORKDIR is required; ${staffName()} cannot use pi workdir`);
		}
		if (piCwd && sameDirectory(dir, piCwd)) {
			this.#o.log.error("lanes_sh_workdir_matches_pi", { shWorkdir: dir, piWorkdir: piCwd });
			throw new LaneError("PI_LANES_SH_WORKDIR must differ from pi workdir");
		}
		return dir;
	}

	async #terminateHelperIfStaleWorkdir(
		helperId: import("@earendil-works/pi-durable").TaskId,
		context: Context,
	): Promise<void> {
		const { harness } = this.#o;
		const meta = await harness.snapshot(LaneHelperTask, helperId, context);
		const childId =
			meta?.childId ??
			(await harness.commit(
				async (tx) => (await tx.scanConversations({ ownerTaskId: helperId }, 1)).items[0]?.id as number | undefined,
				context,
			));
		const childCwd =
			meta?.shWorkdir ??
			(childId === undefined
				? undefined
				: ((await (await harness.conversation(childId as ConversationId, context))?.agent(context))?.cwd ?? undefined));
		if (childCwd === undefined || sameDirectory(childCwd, this.#o.shWorkdir)) return;
		const reason = `PI_LANES_SH_WORKDIR changed from ${childCwd} to ${this.#o.shWorkdir}`;
		const marked = await harness.commit(async (tx) => {
			const task = await tx.task(helperId);
			if (task === undefined || task.state.status === "terminal") return false;
			const doc = await tx.doc(LaneHelperTask, helperId);
			if (doc.abortReason === "sh_workdir_changed" && task.abortRequested) return false;
			doc.suppressWake = true;
			doc.abortReason = "sh_workdir_changed";
			doc.abortDetail = reason;
			return true;
		}, context);
		if (!marked) return;
		await harness.abortTask(helperId, context);
		this.#o.log.warn("lanes_helper_terminated_workdir_change", {
			helperTaskId: helperId,
			childConversationId: childId,
			oldWorkdir: childCwd,
			newWorkdir: this.#o.shWorkdir,
			reason,
		});
	}

	/**
	 * Run right after `Harness.open` and BEFORE `harness.resume()` starts scheduling:
	 * syncs the staff lane's `cwd` to `PI_LANES_SH_WORKDIR` and marks any live staff-lane helpers created under a previous
	 * `PI_LANES_SH_WORKDIR` for abort with a recorded reason so they never resume with the old workdir or instructions.
	 */
	async prepareOnOpen(context: Context = BG): Promise<void> {
		this.#assertDistinctWorkdir(this.#o.piWorkdir);
		const { harness } = this.#o;
		const shId = (await harness.snapshot(LaneMap, context))?.sh as ConversationId | undefined;
		if (shId === undefined) return;
		const existing = await (await harness.conversation(shId, context))?.agent(context);
		if (existing !== undefined && (!existing.cwd || !sameDirectory(existing.cwd, this.#o.shWorkdir))) {
			await harness.commit((tx) => configure(tx, shId, { cwd: this.#o.shWorkdir }), context);
		}
		if (this.#o.activity) await harness.commit((tx) => this.#enableActivityTool(tx, shId), context);
		for (const helper of await listLiveStaffHelpers(harness, shId, context)) {
			await this.#terminateHelperIfStaleWorkdir(helper.id, context);
		}
	}

	/** Make the deferred activity tool visible in the staff lane's model without changing its other tool choices. */
	async #enableActivityTool(tx: Tx, shId: ConversationId): Promise<void> {
		const agent = await tx.doc(AgentDoc, shId);
		const selection = agent.modelTools;
		if (Array.isArray(selection)) {
			if (!selection.includes(BOT_NOTE)) selection.push(BOT_NOTE);
			return;
		}
		const add = selection?.add ?? [];
		const remove = selection?.remove;
		if (!add.includes(BOT_NOTE) || remove?.includes(BOT_NOTE)) {
			agent.modelTools = {
				add: [...new Set([...add, BOT_NOTE])],
				...(remove === undefined ? {} : { remove: remove.filter((name) => name !== BOT_NOTE) }),
			};
		}
	}

	/** Machine inputs and their legacy ledger always belong to General, never a recent topic. */
	get #piKey(): string {
		return chatKey(this.#o.piChat);
	}

	/**
	 * The staff-lane conversation, created once (`lane.map`) with the service's model and thinking level (never a chat's
	 * own choice) and its own dedicated workdir (`PI_LANES_SH_WORKDIR`, never pi's workdir). A first Telegram contact can
	 * use configured defaults before pi has any chats. Machine inputs retain their existing requirement for a pi
	 * conversation.
	 */
	async shConversation(context: Context = BG, defaults?: AgentDefaults): Promise<ConversationId> {
		const { harness } = this.#o;
		const piId = (await harness.snapshot(ChatMap, context))?.chats[this.#piKey] as ConversationId | undefined;
		const pi = piId === undefined ? defaults : await (await harness.conversation(piId, context))?.agent(context);
		if (pi === undefined)
			throw new LaneError(
				piId === undefined ? `no conversation for chat ${this.#o.piChat} yet` : "pi conversation is missing",
			);
		const shWorkdir = this.#assertDistinctWorkdir(pi.cwd ?? this.#o.piWorkdir);
		const known = (await harness.snapshot(LaneMap, context))?.sh;
		if (known !== undefined) {
			const existing = await (await harness.conversation(known as ConversationId, context))?.agent(context);
			if (existing !== undefined && existing.cwd !== shWorkdir) {
				await harness.commit((tx) => configure(tx, known as ConversationId, { cwd: shWorkdir }), context);
			}
			return known as ConversationId;
		}
		return harness.commit(async (tx) => {
			const map = await tx.doc(LaneMap);
			if (map.sh !== undefined) return map.sh as ConversationId;
			const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
			const source = this.#o.defaults ?? pi;
			await configure(tx, created.id, {
				...(source.model === undefined ? {} : { model: source.model }),
				...(source.thinkingLevel === undefined ? {} : { thinkingLevel: source.thinkingLevel }),
				cwd: shWorkdir,
			});
			if (this.#o.activity) await this.#enableActivityTool(tx, created.id);
			map.sh = created.id as number;
			return created.id;
		}, context);
	}

	async piConversation(tx: Tx): Promise<ConversationId> {
		const id = (await tx.doc(ChatMap)).chats[this.#piKey];
		if (id === undefined) throw new LaneError(`no conversation for chat ${this.#o.piChat} yet`);
		return id as ConversationId;
	}

	/** Admit to pi inside the caller's commit: the delivery task answers in Telegram, after the current run. */
	async admitToPi(tx: Tx, id: string, text: string): Promise<void> {
		const conversationId = await this.piConversation(tx);
		const deliver = this.#o.registry.snapshot().task(DELIVER_TASK) as DeliverTask | undefined;
		if (deliver === undefined) throw new LaneError("tg.deliver is not registered");
		await admitIn(tx, conversationId, deliver, {
			chatId: (await tx.doc(ChatInfo, conversationId)).chatId,
			requestId: id,
			content: text,
			whenBusy: "followUp",
		});
	}

	/** Authenticate the producer, then admit in one commit. Known ids answer `known` with their recorded lane. */
	async admit(request: AdmitRequest, context: Context = BG): Promise<AdmitResult> {
		authorizeProducer({
			src: request.src,
			token: request.token,
			allowPath: this.#o.allowPath,
			producersPath: this.#o.producersPath,
		});
		assertExternalIdAllowed(request.id);
		return this.#admitAuthorized(request, context, false);
	}

	/** Hand the morning summary input to `PI_MORNING_RELEASE_BIN in` (text on stdin) before it is routed; off when unset. */
	#saveMorningInput(request: AdmitRequest): void {
		if (request.src !== "book" || request.cls !== MORNING_SUMMARY_CLASS) return;
		if (!this.#o.morningReleaseBin) return;
		try {
			const run = spawnSync(this.#o.morningReleaseBin, ["in"], {
				input: request.text,
				encoding: "utf8",
				timeout: 5000,
			});
			if (run.error) throw run.error;
			if (run.status !== 0) throw new Error(`morning-release exited ${run.status}: ${run.stderr || run.stdout}`);
			this.#o.log.info("lanes_morning_input_saved", {
				src: request.src,
				id: request.id,
				state: String(run.stdout || "").trim(),
			});
		} catch (error) {
			this.#o.log.warn("lanes_morning_input_save_failed", {
				src: request.src,
				id: request.id,
				error: String(error),
			});
		}
	}

	/** Internal admit after authorization (or for engine-internal sources such as `lanes`). */
	async #admitAuthorized(request: AdmitRequest, context: Context = BG, internal = false): Promise<AdmitResult> {
		const { lane, text } = this.#passport(request);
		this.#saveMorningInput(request);
		const key = internal
			? `internal:${encodeURIComponent(request.src)}:${request.id}`
			: inputScopeKey(request.src, request.id);
		const bodySha256 = createHash("sha256").update(request.text, "utf8").digest("hex");
		const legacySnap =
			!internal && request.id !== key ? await this.#o.harness.snapshot(LaneLedger, request.id, context) : undefined;
		const hasMatchingLegacy = legacySnap?.lane !== undefined && legacySnap.src === request.src;
		const needsSh = lane === "sh" && request.expectedLane !== "pi";
		const shId = needsSh ? await this.shConversation(context) : undefined;
		const sh = shId === undefined ? undefined : await this.#o.harness.conversation(shId, context);
		if (needsSh && sh === undefined) throw new LaneError(`${staffName()} conversation is missing`);
		return this.#o.harness.commit(
			(tx) => this.#admitTx(tx, request, lane, text, sh, { key, bodySha256, hasMatchingLegacy }),
			context,
		);
	}

	async #findLegacyRecordedText(tx: Tx, lane: Lane, legacyId: string): Promise<string | undefined> {
		const convId =
			lane === "sh"
				? ((await tx.doc(LaneMap)).sh as ConversationId | undefined)
				: ((await tx.doc(ChatMap)).chats[this.#piKey] as ConversationId | undefined);
		if (convId === undefined) return undefined;
		const sub = await tx.submissionByRequest(convId, legacyId);
		if (sub?.type !== "input") return undefined;
		if (sub.entry !== undefined) {
			const entry = await tx.entry(UserEntry, sub.entry);
			const content = entry?.model?.[0]?.content;
			if (typeof content === "string") return content;
		}
		if (sub.status === "queued") {
			const inbox = await tx.doc(InboxDoc, convId);
			const item = inbox.items.find((each) => each.id === sub.id);
			if (item !== undefined && "content" in item && typeof item.content === "string") return item.content;
		}
		return undefined;
	}

	async #migrateLegacyRecord(
		tx: Tx,
		record: Record<string, unknown>,
		legacy: {
			readonly lane?: Lane;
			readonly cls?: string;
			readonly src?: string;
			readonly at?: number;
			readonly submissionId?: number;
		},
		request: AdmitRequest,
		verifiedBodySha256: string | undefined,
	): Promise<void> {
		Object.assign(record, {
			lane: legacy.lane,
			...(legacy.cls === undefined ? {} : { cls: legacy.cls }),
			src: legacy.src,
			id: request.id,
			...(verifiedBodySha256 === undefined ? {} : { bodySha256: verifiedBodySha256, ...streamPassportFields(request) }),
			...(legacy.at === undefined ? {} : { at: legacy.at }),
			...(legacy.submissionId === undefined ? {} : { submissionId: legacy.submissionId }),
		});
		await tx.retireDoc(LaneLedger, request.id);
	}

	async #admitToLane(
		tx: Tx,
		lane: Lane,
		key: string,
		request: AdmitRequest,
		content: string,
		sh: Awaited<ReturnType<Harness["conversation"]>>,
	): Promise<number | undefined> {
		if (lane === "pi") {
			await this.admitToPi(tx, key, content);
			return undefined;
		}
		if (sh === undefined) throw new LaneError(`${staffName()} conversation is missing`);
		const subId = await sh.admit(tx, { type: "input", content, requestId: key, whenBusy: "followUp" });
		Object.assign(await tx.doc(LaneSubmissionScope, String(subId), null), {
			scope: key,
			src: request.src,
			id: request.id,
			kind: "input" as const,
		});
		const byId = await tx.doc(LaneStaffById, request.id, null);
		if (!byId.keys.includes(key)) byId.keys.push(key);
		return subId as number;
	}

	async #findExistingLedger(
		tx: Tx,
		record: { lane?: Lane; cls?: string; bodySha256?: string; stream?: string; from?: string; pos?: string },
		request: AdmitRequest,
		hasMatchingLegacy: boolean,
	): Promise<
		| {
				readonly existing: {
					lane?: Lane;
					cls?: string;
					src?: string;
					bodySha256?: string;
					stream?: string;
					from?: string;
					pos?: string;
					at?: number;
					submissionId?: number;
				};
				readonly isLegacy: boolean;
		  }
		| undefined
	> {
		if (record.lane !== undefined) return { existing: record, isLegacy: false };
		if (!hasMatchingLegacy) return undefined;
		const legacy = await tx.doc(LaneLedger, request.id, null);
		return legacy.lane !== undefined && legacy.src === request.src ? { existing: legacy, isLegacy: true } : undefined;
	}

	async #handleKnownRecord(
		tx: Tx,
		record: Record<string, unknown> & { lane?: Lane; bodySha256?: string },
		request: AdmitRequest,
		text: string,
		meta: { readonly bodySha256: string; readonly hasMatchingLegacy: boolean },
	): Promise<AdmitResult | undefined> {
		const found = await this.#findExistingLedger(tx, record, request, meta.hasMatchingLegacy);
		if (found === undefined) return undefined;
		const { existing, isLegacy } = found;
		const recordedLane = existing.lane;
		if (recordedLane === undefined) return undefined;
		if (request.expectedLane !== undefined && recordedLane !== request.expectedLane) {
			throw new LaneError(`already admitted to ${recordedLane}, expected ${request.expectedLane}`);
		}
		const savedText =
			existing.bodySha256 === undefined ? await this.#findLegacyRecordedText(tx, recordedLane, request.id) : undefined;
		this.#assertNoConflict(existing, request, meta.bodySha256, { text, savedText });
		const verifiedSha = savedText === undefined ? undefined : meta.bodySha256;
		if (isLegacy) await this.#migrateLegacyRecord(tx, record, existing, request, verifiedSha);
		else if (record.bodySha256 === undefined && verifiedSha !== undefined) {
			Object.assign(record, { bodySha256: verifiedSha, ...streamPassportFields(request) });
		}
		return { status: "known", lane: recordedLane };
	}

	/** Inside the commit: ledger (src-scoped + legacy migration + conflict check), position CAS, admit, record. */
	async #admitTx(
		tx: Tx,
		request: AdmitRequest,
		lane: Lane,
		text: string,
		sh: Awaited<ReturnType<Harness["conversation"]>>,
		meta: { readonly key: string; readonly bodySha256: string; readonly hasMatchingLegacy: boolean },
	): Promise<AdmitResult> {
		const record = await tx.doc(LaneLedger, meta.key, null);
		const known = await this.#handleKnownRecord(tx, record, request, text, meta);
		if (known !== undefined) return known;
		if (request.expectedLane !== undefined && lane !== request.expectedLane) {
			throw new LaneError(`configured lane is ${lane}, expected ${request.expectedLane}`);
		}
		const position =
			request.stream === undefined ? undefined : await tx.doc(LanePosition, `${request.src}/${request.stream}`, null);
		const current = position?.pos ?? "";
		if (position !== undefined && request.from !== undefined && current !== request.from)
			return { status: "stale", lane, pos: current };
		const submissionId = await this.#admitToLane(tx, lane, meta.key, request, formatLaneInput(request, text), sh);
		Object.assign(record, buildLedgerEntry(lane, request, meta.bodySha256, submissionId, this.now()));
		if (position !== undefined && request.pos !== undefined) position.pos = request.pos;
		return { status: "admitted", lane };
	}

	#assertNoConflict(
		record: {
			readonly cls?: string;
			readonly bodySha256?: string;
			readonly stream?: string;
			readonly from?: string;
			readonly pos?: string;
		},
		request: AdmitRequest,
		bodySha256: string,
		legacyBody?: { readonly text: string; readonly savedText: string | undefined },
	): void {
		if (record.cls !== undefined && record.cls !== request.cls) {
			throw new LaneConflictError(
				`conflict for ${request.src}/${request.id}: class ${request.cls} differs from recorded ${record.cls}`,
			);
		}
		if (record.bodySha256 === undefined) {
			if (legacyBody?.savedText !== undefined && legacyBody.savedText !== legacyBody.text) {
				throw new LaneConflictError(`conflict for ${request.src}/${request.id}: body differs from recorded input`);
			}
			return;
		}
		if (record.bodySha256 !== bodySha256) {
			throw new LaneConflictError(`conflict for ${request.src}/${request.id}: body differs from recorded input`);
		}
		if (streamPassportDiffers(record, request)) {
			throw new LaneConflictError(
				`conflict for ${request.src}/${request.id}: stream passport differs from recorded input`,
			);
		}
	}

	/** Passport first (W690 п. 3): id, the position discipline, the source/class pair and its lane, then the body. */
	#passport(request: AdmitRequest): { lane: Lane; text: string } {
		if (!request.id) throw new LaneError("missing id");
		if (POSITIONED.has(request.cls) && (request.stream === undefined || request.from === undefined || !request.pos))
			throw new LaneError(`${request.cls} needs --stream, --from and --pos`);
		const config = readRouteConfig(this.#o.allowPath);
		const lane = route(request.src, request.cls, config);
		const registry = mergeRegistry(config.sources);
		if (request.expectedLane !== undefined && !registered(request.src, request.cls, registry)) {
			throw new LaneError(`unregistered passport ${request.src}/${request.cls}`);
		}
		checkBody(request);
		const text = registered(request.src, request.cls, registry)
			? request.text
			: uiText("unknownClass", { src: request.src, cls: request.cls, text: request.text });
		return { lane, text };
	}

	async position(src: string, stream: string, context: Context = BG): Promise<string | undefined> {
		return this.#o.harness.commit(async (tx) => (await tx.doc(LanePosition, `${src}/${stream}`, null)).pos, context);
	}

	/**
	 * Stop the active staff-lane run and its background helpers without touching Telegram: aborts the run task,
	 * cancels bound helpers (suppressing their wake reports) and writes a passive `[/stop]` boundary so queued
	 * independent inputs continue.
	 */
	async stopStaff(
		context: Context = BG,
		options: Pick<StopStaffOptions, "waitTimeoutMs" | "onStillStopping"> = {},
	): Promise<StopStaffResult> {
		return stopStaffRun(
			this.#o.harness,
			{
				now: () => this.now(),
				...(options.waitTimeoutMs !== undefined
					? { waitTimeoutMs: options.waitTimeoutMs }
					: this.#o.stopTimeoutMs !== undefined
						? { waitTimeoutMs: this.#o.stopTimeoutMs }
						: {}),
				...(options.onStillStopping === undefined ? {} : { onStillStopping: options.onStillStopping }),
			},
			context,
		);
	}

	/** The stuck-lane notice (Д5): a staff-lane run older than `stuckMinutes` is reported to pi once, keyed by the run's task. */
	async checkStuck(context: Context = BG): Promise<string | undefined> {
		const shId = await this.shConversation(context);
		const live = await this.#o.harness.snapshot(LiveDoc, shId, context);
		const run = live?.run;
		if (run === undefined) {
			this.#runSeen.clear();
			return undefined;
		}
		const taskId = run.taskId as number;
		const first = this.#runSeen.get(taskId) ?? this.now();
		this.#runSeen.set(taskId, first);
		const minutes = Math.floor((this.now() - first) / 60_000);
		if (minutes < this.#o.stuckMinutes) return undefined;
		const id = `stuck:sh:${taskId}`;
		const result = await this.#admitAuthorized(
			{
				src: "lanes",
				cls: STUCK_CLASS,
				id,
				text: uiText("stuckNotice", { task: String(taskId), minutes, inputs: run.inputs.length }),
			},
			context,
			true,
		);
		return result.status === "admitted" ? id : undefined;
	}

	async #dispatch(request: Record<string, unknown>): Promise<object> {
		if (request.op === "position") return this.#dispatchPosition(request);
		if (request.op === "admit") return { ok: true, ...(await this.admit(parseAdmitRequest(request))) };
		if (request.op === "admit-lane") {
			const lane = request.expectedLane;
			if (lane !== "pi" && lane !== "sh") throw new LaneError("expectedLane must be pi or sh");
			return { ok: true, ...(await this.admit({ ...parseAdmitRequest(request), expectedLane: lane })) };
		}
		return { ok: false, error: `unknown op ${String(request.op)}`, retry: false };
	}

	async #dispatchPosition(request: Record<string, unknown>): Promise<object> {
		const src = stringOr(request.src, "");
		authorizeProducer({
			src,
			token: optionalString(request.token),
			allowPath: this.#o.allowPath,
			producersPath: this.#o.producersPath,
		});
		const stream = optionalString(request.stream);
		if (!stream) throw new LaneError("missing stream");
		return { ok: true, pos: (await this.position(src, stream)) ?? null };
	}

	#handleError(src: string | undefined, error: unknown): object {
		const message = error instanceof Error ? error.message : String(error);
		if (error instanceof LaneAuthError) {
			this.#o.log.warn("lanes_auth_refused", { src, error: message });
			return { ok: false, error: message, code: "unauthorized", retry: false };
		}
		if (error instanceof LaneConflictError) {
			this.#o.log.warn("lanes_admit_conflict", { src, error: message });
			return { ok: false, error: message, code: "conflict", retry: false };
		}
		if (!(error instanceof LaneError)) this.#o.log.warn("lanes_admit_failed", { error: message });
		return { ok: false, error: message, retry: !(error instanceof LaneError) };
	}

	async #handle(line: string): Promise<object> {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return { ok: false, error: "bad json", retry: false };
		}
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { ok: false, error: "request must be a JSON object", retry: false };
		}
		const request = parsed as Record<string, unknown>;
		const src = typeof request.src === "string" ? request.src : undefined;
		try {
			return await this.#dispatch(request);
		} catch (error) {
			return this.#handleError(src, error);
		}
	}

	#serve(socket: Socket): void {
		const maxLineBytes = this.#o.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
		const receiveTimeoutMs = this.#o.receiveTimeoutMs ?? DEFAULT_RECEIVE_TIMEOUT_MS;
		const chunks: Buffer[] = [];
		let bufferedBytes = 0;
		let done = false;

		this.#sockets.add(socket);

		const clearTimer = () => {
			clearTimeout(timer);
			this.#socketTimers.delete(timer);
		};

		const replyAndClose = (reply: object) => {
			clearTimer();
			if (socket.destroyed) return;
			try {
				if (socket.writable) socket.end(`${JSON.stringify(reply)}\n`);
				else socket.destroy();
			} catch {
				socket.destroy();
			}
		};

		const timer = setTimeout(() => {
			if (done) return;
			done = true;
			chunks.length = 0;
			bufferedBytes = 0;
			this.#o.log.warn("lanes_socket_timeout", { timeoutMs: receiveTimeoutMs });
			replyAndClose({ ok: false, error: "request timeout", code: "timeout", retry: true });
		}, receiveTimeoutMs);
		timer.unref();
		this.#socketTimers.add(timer);

		const onLine = (line: string) => {
			void this.#handle(line).then(
				(reply) => replyAndClose(reply),
				(error) => replyAndClose(this.#handleError(undefined, error)),
			);
		};

		const failTooLarge = (lineBytes: number) => {
			done = true;
			chunks.length = 0;
			bufferedBytes = 0;
			this.#o.log.warn("lanes_socket_too_large", { bytes: lineBytes, maxLineBytes });
			replyAndClose({
				ok: false,
				error: `request too large (max ${maxLineBytes} bytes)`,
				code: "too_large",
				retry: false,
			});
		};

		const finishLine = (buf: Buffer, nl: number) => {
			done = true;
			clearTimer();
			if (nl > 0) chunks.push(buf.subarray(0, nl));
			const line = Buffer.concat(chunks).toString("utf8");
			chunks.length = 0;
			bufferedBytes = 0;
			onLine(line);
		};

		socket.on("data", (chunk: Buffer) => {
			if (done) return;
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			const nl = buf.indexOf(0x0a);
			const lineBytes = bufferedBytes + (nl >= 0 ? nl : buf.length);
			if (lineBytes > maxLineBytes) return failTooLarge(lineBytes);
			if (nl >= 0) return finishLine(buf, nl);
			chunks.push(buf);
			bufferedBytes += buf.length;
		});

		socket.on("close", () => {
			done = true;
			clearTimer();
			this.#sockets.delete(socket);
		});
		socket.on("error", () => {
			done = true;
			clearTimer();
			this.#sockets.delete(socket);
			socket.destroy();
		});
	}

	/** Count and total UTF-8 byte size of live `lanes.action-intent` documents. */
	async actionIntentStats(context: Context = BG): Promise<ActionIntentStats> {
		return measureActionIntents(this.#o.storage, context);
	}

	/** Retire `lanes.action-intent` documents only for provably completed inputs (preserving stopped/interrupted proof). */
	async pruneCompletedActionIntents(
		options: { readonly minAgeMs?: number } = {},
		context: Context = BG,
	): Promise<number> {
		return pruneIntents(
			this.#o.harness,
			this.#o.storage,
			{ now: () => this.now(), minAgeMs: options.minAgeMs ?? this.#o.intentRetentionMs },
			context,
		);
	}

	/** Listen on the socket (owner-only) and start the stuck watchdog. Call after the channel started. */
	async start(): Promise<void> {
		this.#assertDistinctWorkdir(this.#o.piWorkdir);
		await this.shConversation().catch((error) => this.#o.log.warn("lanes_sh_later", { error: String(error) }));
		const pruned = await this.pruneCompletedActionIntents().catch((error) => {
			this.#o.log.warn("lanes_intent_prune_failed", { error: String(error) });
			return 0;
		});
		const intentStats = await this.actionIntentStats().catch((error) => {
			this.#o.log.warn("lanes_intent_stats_failed", { error: String(error) });
			return { count: 0, bytes: 0, started: 0, completed: 0, failed: 0 };
		});
		rmSync(this.#o.socketPath, { force: true });
		const server = createServer((socket) => this.#serve(socket));
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen({ path: this.#o.socketPath, readableAll: false, writableAll: false }, () => resolve());
		});
		this.#server = server;
		this.#timer = setInterval(() => {
			this.checkStuck().catch((error) => this.#o.log.warn("lanes_stuck_check_failed", { error: String(error) }));
		}, 60_000);
		this.#timer.unref();
		this.#o.log.info("lanes_started", {
			socket: this.#o.socketPath,
			shWorkdir: this.#o.shWorkdir,
			actionIntentsCount: intentStats.count,
			actionIntentsBytes: intentStats.bytes,
			actionIntentsStarted: intentStats.started,
			actionIntentsCompleted: intentStats.completed,
			actionIntentsFailed: intentStats.failed,
			actionIntentsPruned: pruned,
		});
	}

	async stop(): Promise<void> {
		if (this.#timer !== undefined) clearInterval(this.#timer);
		for (const timer of this.#socketTimers) clearTimeout(timer);
		this.#socketTimers.clear();
		for (const socket of this.#sockets) socket.destroy();
		this.#sockets.clear();
		const server = this.#server;
		this.#server = undefined;
		if (server !== undefined) await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(this.#o.socketPath, { force: true });
	}
}

function stringOr(value: unknown, fallback: string): string {
	return typeof value === "string" ? value : fallback;
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function parseAdmitRequest(request: Record<string, unknown>): AdmitRequest {
	return {
		src: stringOr(request.src, ""),
		cls: stringOr(request.cls, ""),
		id: stringOr(request.id, ""),
		text: stringOr(request.text, ""),
		...(typeof request.token === "string" ? { token: request.token } : {}),
		...(typeof request.len === "number" ? { len: request.len } : {}),
		...(typeof request.sha256 === "string" ? { sha256: request.sha256 } : {}),
		...(typeof request.stream === "string" ? { stream: request.stream } : {}),
		...(typeof request.from === "string" ? { from: request.from } : {}),
		...(typeof request.pos === "string" ? { pos: request.pos } : {}),
	};
}

function streamPassportDiffers(
	record: { readonly stream?: string; readonly from?: string; readonly pos?: string },
	request: AdmitRequest,
): boolean {
	return (
		(record.stream ?? undefined) !== (request.stream ?? undefined) ||
		(record.from ?? undefined) !== (request.from ?? undefined) ||
		(record.pos ?? undefined) !== (request.pos ?? undefined)
	);
}

function streamPassportFields(request: AdmitRequest): { stream?: string; from?: string; pos?: string } {
	return {
		...(request.stream === undefined ? {} : { stream: request.stream }),
		...(request.from === undefined ? {} : { from: request.from }),
		...(request.pos === undefined ? {} : { pos: request.pos }),
	};
}

function buildLedgerEntry(
	lane: Lane,
	request: AdmitRequest,
	bodySha256: string,
	submissionId: number | undefined,
	at: number,
) {
	return {
		lane,
		cls: request.cls,
		src: request.src,
		id: request.id,
		bodySha256,
		...streamPassportFields(request),
		...(submissionId === undefined ? {} : { submissionId }),
		at,
	};
}

function intentRetentionMsFromEnv(env: Readonly<Record<string, string | undefined>>): number {
	if (env.PI_LANES_INTENT_RETENTION_DAYS === undefined) return DEFAULT_INTENT_RETENTION_MS;
	return parsePositiveInt(env.PI_LANES_INTENT_RETENTION_DAYS, 7) * 24 * 60 * 60 * 1000;
}

function resolveShWorkdir(env: Readonly<Record<string, string | undefined>>, piWorkdir: string, log: Logger): string {
	try {
		return validateShWorkdir(env.PI_LANES_SH_WORKDIR, piWorkdir);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		log.error("lanes_start_refused", { error: message });
		throw new StartupError(message, 1);
	}
}

/**
 * Lanes from the environment: `PI_LANES_SOCKET`, `PI_LANES_ALLOW`, `PI_LANES_PRODUCERS`, `PI_LANES_PI_CHAT`,
 * `PI_LANES_SH_WORKDIR` (required, distinct from `PI_WORKDIR`), `PI_LANES_STUCK_MIN`.
 */
export function openLanes(
	env: Readonly<Record<string, string | undefined>>,
	deps: {
		harness: Harness;
		storage?: Storage;
		registry: LanesOptions["registry"];
		log: Logger;
		config: { readonly dataDir: string; readonly workdir: string; readonly allowedUserIds: readonly number[] };
		now?: (() => number) | undefined;
		stopTimeoutMs?: number | undefined;
		activity?: boolean | undefined;
		defaults?: AgentDefaults | undefined;
	},
): Lanes {
	const shWorkdir = resolveShWorkdir(env, deps.config.workdir, deps.log);
	const producersPath = env.PI_LANES_PRODUCERS?.trim();
	return new Lanes({
		harness: deps.harness,
		...(deps.storage === undefined ? {} : { storage: deps.storage }),
		registry: deps.registry,
		log: deps.log,
		socketPath: env.PI_LANES_SOCKET ?? join(deps.config.dataDir, "pi-intake.sock"),
		allowPath: env.PI_LANES_ALLOW ?? join(deps.config.dataDir, "lanes.json"),
		...(producersPath ? { producersPath } : {}),
		piChat: Number(env.PI_LANES_PI_CHAT ?? deps.config.allowedUserIds[0]),
		activity: deps.activity === true,
		...(deps.defaults === undefined ? {} : { defaults: deps.defaults }),
		shWorkdir,
		piWorkdir: deps.config.workdir,
		stuckMinutes: Number(env.PI_LANES_STUCK_MIN ?? 30),
		maxLineBytes: parsePositiveInt(env.PI_LANES_MAX_LINE_BYTES, DEFAULT_MAX_LINE_BYTES),
		receiveTimeoutMs: parsePositiveInt(env.PI_LANES_SOCKET_TIMEOUT_MS, DEFAULT_RECEIVE_TIMEOUT_MS),
		intentRetentionMs: intentRetentionMsFromEnv(env),
		stopTimeoutMs: deps.stopTimeoutMs ?? stopWaitTimeoutMsFromEnv(env, deps.log),
		...(env.PI_MORNING_RELEASE_BIN ? { morningReleaseBin: env.PI_MORNING_RELEASE_BIN } : {}),
		...(deps.now === undefined ? {} : { now: deps.now }),
	});
}
