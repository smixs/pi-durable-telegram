import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { PromptInput, ToolExecutionApi, ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable";
import { defineExtension, type Extension, section, wrapTool } from "@earendil-works/pi-durable";
import { createBashTool, createReadTool } from "@earendil-works/pi-durable/tools";
import { piAgentDir } from "../config/pi-home.ts";
import { parseList } from "../config/schema.ts";
import {
	isHelperChild,
	type LineRange,
	normalizeReadPath,
	parseGuardConfig,
	type SkillPart,
	SkillReads,
	watchCompactionGuard,
} from "./helper-compaction.ts";
import { helperResumeSection } from "./helper-resume.ts";
import { expandPath, type PluginContext } from "./load.ts";

type Found = { path: string; folder: string; stamp: string };
type SkillEntry = { name: string; description: string; path: string };
const MAX_SKILLS = 200;
/** Top-level `name` and `description` of a YAML frontmatter: plain, quoted or `>`/`|` block values. */
export function parseFrontmatter(text: string): { name?: string; description?: string } {
	const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
	const end = lines.findIndex((line, i) => i > 0 && line.trimEnd() === "---");
	if (lines[0]?.trimEnd() !== "---" || end < 0) return {};
	const out: { name?: string; description?: string } = {};
	lines.slice(1, end).forEach((line, i, body) => {
		const match = /^(name|description):(.*)$/.exec(line);
		if (match === null) return;
		const head = match[2]?.trim() ?? "";
		const rest = body.slice(i + 1);
		const stop = rest.findIndex((l) => /^\S/.test(l));
		const more = (stop < 0 ? rest : rest.slice(0, stop)).map((l) => l.trim());
		const value = [/^[>|][+-]?$/.test(head) ? "" : head, ...more].filter(Boolean).join(" ");
		out[match[1] as "name" | "description"] = /^(['"])(.*)\1$/s.exec(value)?.[2] ?? value;
	});
	return out;
}

async function walk(roots: readonly string[]): Promise<Found[]> {
	const found: Found[] = [];
	for (const root of roots) {
		for (const folder of (await readdir(root).catch(() => [])).sort()) {
			const path = join(root, folder, "SKILL.md");
			const info = await stat(path).catch(() => undefined);
			if (info?.isFile() === true) found.push({ path, folder, stamp: `${path}:${info.mtimeMs}:${info.size}` });
		}
	}
	return found;
}

async function collect(found: readonly Found[]): Promise<SkillEntry[]> {
	const seen = new Set<string>();
	const entries: SkillEntry[] = [];
	for (const skill of found) {
		const meta = parseFrontmatter(await readFile(skill.path, "utf8").catch(() => ""));
		const name = (meta.name || skill.folder).trim();
		const description = meta.description?.replace(/\s+/g, " ").trim().slice(0, 1024);
		if (!description || seen.has(name)) continue;
		seen.add(name);
		entries.push({ name, description, path: skill.path });
	}
	return entries;
}

function formatEntries(entries: readonly SkillEntry[], roots: readonly string[]): string {
	if (entries.length === 0) return `No skills found in ${roots.join(", ")}.`;
	const lines = entries.map((skill) => `- ${skill.name}: ${skill.description}\n  ${skill.path}`);
	const more = lines.length > MAX_SKILLS ? [`...and ${lines.length - MAX_SKILLS} more`] : [];
	const head = "When a task matches one of these skills, first read its SKILL.md with the read tool and follow it.";
	return [head, ...lines.slice(0, MAX_SKILLS), ...more].join("\n");
}

type SkillsIndex = {
	readonly entries: readonly SkillEntry[];
	/** Both the written and the resolved path of every SKILL.md, so either spelling is recognised. */
	readonly namesByPath: ReadonlyMap<string, string>;
};

/** The skills index, rebuilt only when a SKILL.md appears, disappears or changes, so its content stays stable. */
export function createSkillsIndex(roots: readonly string[]): () => Promise<SkillsIndex> {
	let cached: { print: string; index: SkillsIndex } | undefined;
	return async () => {
		const found = await walk(roots);
		const print = found.map((skill) => skill.stamp).join("\n");
		if (cached?.print === print) return cached.index;
		const entries = await collect(found);
		const namesByPath = new Map<string, string>();
		for (const entry of entries) {
			namesByPath.set(entry.path, entry.name);
			const resolved = await realpath(entry.path).catch(() => undefined);
			if (resolved !== undefined) namesByPath.set(resolved, entry.name);
		}
		cached = { print, index: { entries, namesByPath } };
		return cached.index;
	};
}

/** The skills section text, rebuilt only when a SKILL.md appears, disappears or changes, so the text stays stable. */
export function createSkillsReader(roots: readonly string[]): () => Promise<string> {
	const index = createSkillsIndex(roots);
	return async () => formatEntries((await index()).entries, roots);
}

/** Roots by priority: `<workdir>/skills`, pi's own skills, then `PI_SKILLS_DIRS`. */
export function skillRoots(ctx: Pick<PluginContext, "env" | "workdir">): string[] {
	const extra = parseList(ctx.env.PI_SKILLS_DIRS).map((dir) => expandPath(dir, ctx));
	return [...new Set([join(ctx.workdir, "skills"), join(piAgentDir(ctx.env), "skills"), ...extra])];
}

/** Count lines like the read tool's text accounting: a trailing newline ends the last line rather than adding one. */
function lineCount(text: string): number {
	if (text === "") return 0;
	return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/** Merge one inclusive line range into sorted inclusive ranges, joining touching ranges. */
export function mergeLineRanges(ranges: readonly LineRange[], start: number, end: number): LineRange[] {
	if (end < start) return ranges.map((range) => [...range] as LineRange);
	const sorted = [...ranges.map((range) => [...range] as LineRange), [start, end] as LineRange].sort(
		(a, b) => a[0] - b[0],
	);
	const merged: LineRange[] = [];
	for (const range of sorted) {
		const last = merged.at(-1);
		if (last !== undefined && range[0] <= last[1] + 1) {
			last[1] = Math.max(last[1], range[1]);
		} else {
			merged.push([...range] as LineRange);
		}
	}
	return merged;
}

/** Whether inclusive ranges cover every line of a file. */
export function lineRangesCover(ranges: readonly LineRange[], totalLines: number): boolean {
	if (totalLines === 0) return true;
	let covered = 0;
	for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
		if (start <= covered + 1) covered = Math.max(covered, end);
		if (covered >= totalLines) return true;
	}
	return false;
}

function continuationRange(result: ToolExecutionResult, start: number, totalLines: number): LineRange | undefined {
	const more = result.diagnostics
		?.map((diagnostic) => /(\d+) more lines in file\. Use offset=(\d+) to continue\./.exec(diagnostic.message))
		.find((match) => match !== null);
	if (more === null || more === undefined) return undefined;
	const end = Number(more[2]) - 1;
	return end >= start ? [start, Math.min(end, totalLines)] : undefined;
}

function truncatedRange(result: ToolExecutionResult, start: number, totalLines: number): LineRange | null | undefined {
	const truncation = (
		result.details as { truncation?: { outputLines?: number; firstLineExceedsLimit?: boolean } } | undefined
	)?.truncation;
	if (truncation === undefined) return undefined;
	if (truncation.firstLineExceedsLimit === true || (truncation.outputLines ?? 0) <= 0) return null;
	return [start, Math.min(start + (truncation.outputLines ?? 0) - 1, totalLines)];
}

/** The inclusive lines a successful read showed, or undefined when it showed no complete line. */
function readLineRange(
	args: { offset?: number; limit?: number },
	result: ToolExecutionResult,
	totalLines: number,
): LineRange | undefined {
	if (totalLines === 0) return [1, 0];
	if (args.limit !== undefined && args.limit <= 0) return undefined;
	const start = Math.max(1, Math.trunc(args.offset ?? 1));
	const continuation = continuationRange(result, start, totalLines);
	if (continuation !== undefined) return continuation;
	const truncated = truncatedRange(result, start, totalLines);
	if (truncated !== undefined) return truncated ?? undefined;
	return [start, totalLines];
}

/** Merge the new portion into the document and promote the skill to `reads` only once every line was covered. */
function rememberSkillPortion(
	doc: {
		reads: Record<string, string>;
		parts: Record<string, SkillPart>;
		helper: boolean;
	},
	path: string,
	skillName: string,
	totalLines: number,
	range: LineRange | undefined,
): void {
	doc.helper = true;
	if (doc.reads[path] !== undefined) return;
	if (totalLines === 0) {
		doc.reads[path] = skillName;
		return;
	}
	if (range === undefined) return;
	const previous = doc.parts[path];
	const before = previous?.totalLines === totalLines ? previous.ranges : [];
	const ranges = mergeLineRanges(before, range[0], range[1]);
	if (lineRangesCover(ranges, totalLines)) {
		doc.reads[path] = skillName;
		delete doc.parts[path];
		return;
	}
	doc.parts[path] = { totalLines, ranges };
}

/**
 * Record a successful SKILL.md read in a helper child. A partial read updates the line ranges but does not count as
 * read until the merged ranges cover the file; reads in pi's own conversations are deliberately not recorded.
 */
async function noteSkillRead(
	args: { path: string; offset?: number; limit?: number },
	result: ToolExecutionResult,
	api: ToolExecutionApi,
	context: Context,
	index: () => Promise<SkillsIndex>,
): Promise<void> {
	if (api.env === undefined) return;
	const written = await api.env.absolutePath(args.path, context);
	if (!written.ok) return;
	const normalized = normalizeReadPath(args.path);
	const exists = normalized === args.path ? undefined : await api.env.exists(written.value, context);
	// As in Durable, an existing literal name wins over the plain-space spelling.
	const abs = exists?.ok && !exists.value ? await api.env.absolutePath(normalized, context) : written;
	if (!abs.ok) return;
	const { namesByPath } = await index();
	const skillName = namesByPath.get(abs.value);
	if (skillName === undefined) return;
	const text = await readFile(abs.value, "utf8").catch(() => undefined);
	if (text === undefined) return;
	const totalLines = lineCount(text);
	const range = readLineRange(args, result, totalLines);
	await api.commit(async (tx) => {
		if (!(await isHelperChild(tx, api.conversationId))) return undefined;
		rememberSkillPortion(await tx.doc(SkillReads, api.conversationId), abs.value, skillName, totalLines, range);
		return undefined;
	}, context);
}

/** The section text with the skills this helper conversation fully read filtered out, so a compaction never re-triggers them. */
async function renderSection(
	input: PromptInput,
	context: Context,
	index: () => Promise<SkillsIndex>,
	roots: readonly string[],
): Promise<string | undefined> {
	const { entries } = await index();
	if (entries.length === 0) return formatEntries([], roots);
	const doc = await input.read.snapshot(SkillReads, input.conversationId, context).catch(() => undefined);
	const readNames = doc?.helper === true ? new Set(Object.values(doc.reads ?? {})) : new Set<string>();
	if (readNames.size === 0) return formatEntries(entries, roots);
	const unread = entries.filter((skill) => !readNames.has(skill.name));
	const note = `Already read in this conversation; follow them and do not re-read them: ${[...readNames].sort().join(", ")}.`;
	if (unread.length === 0) return note;
	return `${formatEntries(unread, roots)}\n${note}`;
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'"'"'`)}'`;
}

type BashObservation = {
	readonly command: string;
	changed(context: Context): Promise<boolean>;
	cleanup(context: Context): Promise<void>;
};

/**
 * Instrument one bash invocation so cd/pushd/popd register every git worktree the command enters before the next
 * command can change it. The EXIT trap compares the first stamp of each entered tree with its final stamp; user output
 * and the command exit status stay untouched.
 */
function observedBashCommand(command: string, beforePath: string, donePath: string): string {
	return `_pi_helper_guard_before=${shellQuote(beforePath)}
_pi_helper_guard_done=${shellQuote(donePath)}
_pi_helper_guard_seen=
_pi_helper_guard_stamp() (
	builtin cd -- "$1" 2>/dev/null || exit 0
	if command git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
		{
			printf 'head\\n'; command git rev-parse HEAD 2>/dev/null || printf 'none\\n';
			printf '\\nstatus\\n'; command git status --porcelain=v2 --untracked-files=all 2>/dev/null;
			printf '\\ndiff\\n'; command git diff --binary --no-ext-diff HEAD -- . 2>/dev/null | command git hash-object --stdin 2>/dev/null;
			printf '\\nuntracked\\n';
			command git ls-files -o --exclude-standard 2>/dev/null | while IFS= read -r file; do
				printf '%s\\n' "$file";
				command git hash-object -- "$file" 2>/dev/null || true;
			done;
		} | command git hash-object --stdin 2>/dev/null
	fi
)
_pi_helper_guard_observe_dir() {
	[ -d "$1" ] || return 0
	case ";\${_pi_helper_guard_seen};" in
		*";$1;"*) return 0 ;;
	esac
	_pi_helper_guard_seen="\${_pi_helper_guard_seen};$1"
	_pi_helper_guard_hash=$(_pi_helper_guard_stamp "$1")
	if [ -n "$_pi_helper_guard_hash" ]; then
		printf '%s %s\\n' "$_pi_helper_guard_hash" "$1" >> "$_pi_helper_guard_before"
	fi
}
_pi_helper_guard_finish() {
	[ "\${_pi_helper_guard_finished:-0}" = 0 ] || return 0
	_pi_helper_guard_finished=1
	_pi_helper_guard_changed=0
	if [ -f "$_pi_helper_guard_before" ]; then
		while IFS= read -r _pi_helper_guard_line || [ -n "$_pi_helper_guard_line" ]; do
			_pi_helper_guard_hash=\${_pi_helper_guard_line%% *}
			_pi_helper_guard_dir=\${_pi_helper_guard_line#* }
			[ "$_pi_helper_guard_dir" != "$_pi_helper_guard_line" ] || continue
			_pi_helper_guard_now=$(_pi_helper_guard_stamp "$_pi_helper_guard_dir")
			if [ -n "$_pi_helper_guard_now" ] && [ "$_pi_helper_guard_now" != "$_pi_helper_guard_hash" ]; then
				_pi_helper_guard_changed=1
				break
			fi
		done < "$_pi_helper_guard_before"
	fi
	printf '%s\\n' "$_pi_helper_guard_changed" > "$_pi_helper_guard_done"
}
cd() {
	builtin cd "$@" || return
	_pi_helper_guard_observe_dir "$PWD"
}
pushd() {
	builtin pushd "$@" || return
	_pi_helper_guard_observe_dir "$PWD"
}
popd() {
	builtin popd "$@" || return
	_pi_helper_guard_observe_dir "$PWD"
}
trap '_pi_helper_guard_finish' EXIT
export -f _pi_helper_guard_stamp _pi_helper_guard_observe_dir cd pushd popd 2>/dev/null || true
export _pi_helper_guard_before _pi_helper_guard_done _pi_helper_guard_seen 2>/dev/null || true
_pi_helper_guard_observe_dir "$PWD"
${command}`;
}

/** Create the per-call observation files; any failure falls back to the original cwd-only stamp. */
async function observeBash(
	command: string,
	api: ToolExecutionApi,
	context: Context,
): Promise<BashObservation | undefined> {
	const env = api.env;
	if (env === undefined) return undefined;
	const before = await env.createTempFile({ prefix: "pi-helper-guard-before-" }, context).catch(() => undefined);
	const done = await env.createTempFile({ prefix: "pi-helper-guard-done-" }, context).catch(() => undefined);
	if (before?.ok !== true || done?.ok !== true) {
		if (before?.ok === true)
			await env.remove(before.value, { recursive: false, force: true }, context).catch(() => undefined);
		if (done?.ok === true)
			await env.remove(done.value, { recursive: false, force: true }, context).catch(() => undefined);
		return undefined;
	}
	const beforePath = before.value;
	const donePath = done.value;
	return {
		command: observedBashCommand(command, beforePath, donePath),
		changed: async (changeContext) => {
			const text = await env.readTextFile(donePath, changeContext).catch(() => undefined);
			return text?.ok === true && text.value.trim() === "1";
		},
		cleanup: async (cleanupContext) => {
			await env.remove(beforePath, { recursive: false, force: true }, cleanupContext).catch(() => undefined);
			await env.remove(donePath, { recursive: false, force: true }, cleanupContext).catch(() => undefined);
		},
	};
}

/** A small hash of HEAD plus tracked and untracked worktree state, or undefined outside a git work tree. */
async function workingTreeStamp(api: ToolExecutionApi, context: Context): Promise<string | undefined> {
	const env = api.env;
	if (env === undefined) return undefined;
	let output = "";
	const command = [
		"if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then",
		"  {",
		"    printf 'head\\n'; git rev-parse HEAD 2>/dev/null || printf 'none\\n';",
		"    printf '\\nstatus\\n'; git status --porcelain=v2 --untracked-files=all 2>/dev/null;",
		"    printf '\\ndiff\\n'; git diff --binary --no-ext-diff HEAD -- . 2>/dev/null | git hash-object --stdin 2>/dev/null;",
		"    printf '\\nuntracked\\n';",
		"    git ls-files -o --exclude-standard 2>/dev/null | while IFS= read -r file; do",
		"      printf '%s\\n' \"$file\";",
		'      git hash-object -- "$file" 2>/dev/null || true;',
		"    done;",
		"  } | git hash-object --stdin 2>/dev/null",
		"fi",
	].join("\n");
	const result = await env
		.exec(
			command,
			{
				cwd: env.cwd,
				timeout: 10,
				onOutput: (text) => {
					output += text;
				},
			},
			context,
		)
		.catch(() => undefined);
	if (result?.ok !== true || result.value.exitCode !== 0) return undefined;
	const stamp = output.trim();
	return /^[0-9a-f]{40,64}$/.test(stamp) ? stamp : undefined;
}

type BashExecute = ToolRegistration["execute"];
type BashArgs = Parameters<BashExecute>[0];
type BashResult = Awaited<ReturnType<BashExecute>>;
type BashPreparation = {
	readonly args: BashArgs;
	readonly observation?: BashObservation;
	readonly before?: string;
};

function successfulBashResult(result: BashResult): result is ToolExecutionResult {
	return result !== undefined && typeof result === "object" && !("kind" in result) && result.isError !== true;
}

async function prepareBashExecution(args: BashArgs, api: ToolExecutionApi, context: Context): Promise<BashPreparation> {
	const original = args as Record<string, unknown>;
	const command = original.command;
	if (typeof command !== "string") {
		return { args, before: await workingTreeStamp(api, context).catch(() => undefined) };
	}
	const observation = await observeBash(command, api, context).catch(() => undefined);
	if (observation === undefined) {
		return { args, before: await workingTreeStamp(api, context).catch(() => undefined) };
	}
	return { args: { ...original, command: observation.command } as BashArgs, observation };
}

async function bashChanged(preparation: BashPreparation, api: ToolExecutionApi, context: Context): Promise<boolean> {
	if (preparation.observation !== undefined) return preparation.observation.changed(context).catch(() => false);
	const after = await workingTreeStamp(api, context).catch(() => undefined);
	return preparation.before !== undefined && after !== undefined && preparation.before !== after;
}

async function runObservedBash(
	base: BashExecute,
	preparation: BashPreparation,
	api: ToolExecutionApi,
	context: Context,
): Promise<BashResult> {
	try {
		return await base(preparation.args, api, context);
	} catch (error) {
		await preparation.observation?.cleanup(context).catch(() => undefined);
		throw error;
	}
}

async function executeBashWithObservation(
	base: BashExecute,
	args: BashArgs,
	api: ToolExecutionApi,
	context: Context,
): Promise<BashResult> {
	const preparation = await prepareBashExecution(args, api, context);
	const result = await runObservedBash(base, preparation, api, context);
	if (!successfulBashResult(result)) {
		await preparation.observation?.cleanup(context).catch(() => undefined);
		return result;
	}
	// Keep both outcomes with the result so an unchanged tree never falls back to the command text.
	const helperWorktreeChanged = await bashChanged(preparation, api, context).catch(() => false);
	await preparation.observation?.cleanup(context).catch(() => undefined);
	const details = result.details;
	return {
		...result,
		details: {
			...(details && typeof details === "object" && !Array.isArray(details) ? details : {}),
			helperWorktreeChanged,
		},
	};
}

export default function skillsPlugin(ctx: PluginContext): Extension {
	const roots = skillRoots(ctx);
	const index = createSkillsIndex(roots);
	const config = parseGuardConfig(ctx);
	watchCompactionGuard(ctx, config);
	return defineExtension({
		name: "skills",
		sections: [
			section("skills", (input, context) => renderSection(input, context, index, roots)),
			helperResumeSection(ctx),
		],
		wraps: [
			wrapTool(createBashTool() as unknown as ToolRegistration, (base) => ({
				...base,
				execute: (args, api, context) => executeBashWithObservation(base.execute, args, api, context),
			})),
			wrapTool(createReadTool() as unknown as ToolRegistration, (base) => ({
				...base,
				execute: async (args, api, context) => {
					const result = await base.execute(args, api, context);
					if (result !== undefined && typeof result === "object" && !("kind" in result) && result.isError !== true) {
						const path = (args as { path?: unknown }).path;
						if (typeof path === "string")
							await noteSkillRead(
								args as { path: string; offset?: number; limit?: number },
								result,
								api,
								context,
								index,
							).catch(() => undefined);
					}
					return result;
				},
			})),
		],
	});
}
