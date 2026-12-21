import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { type FauxProviderHandle, fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	CompactionEntry,
	type ConversationId,
	type EntryId,
	ToolResultEntry,
	type Tx,
	UserEntry,
} from "@earendil-works/pi-durable";
import { SkillReads } from "../../src/plugins/helper-compaction.ts";
import { createHelperTask } from "../../src/plugins/helper-task.ts";
import { CHAT, newFaux, startTestAgent, tempDir } from "../helpers/agent.ts";
import { sleep, waitFor } from "../helpers/env.ts";
import { FakeTelegram } from "../helpers/fake-telegram.ts";
import { lastUserText, textOf, untilAborted, words } from "../helpers/faux-steps.ts";
import { textUpdate } from "../helpers/updates.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function toolNames(messages: readonly Message[]): string[] {
	const names = new Set<string>();
	for (const message of messages) {
		if (message.role !== "system") continue;
		for (const tool of message.toolsAdded ?? []) names.add(tool.name);
		for (const tool of message.toolsRemoved ?? []) names.delete(tool.name);
	}
	return [...names];
}

/** Every prompt section text in effect across the request's system messages: later messages replace by key. */
const systemText = (messages: readonly Message[]): string => {
	const sections = new Map<string, string | null>();
	for (const message of messages) {
		if (message.role !== "system") continue;
		for (const [key, value] of Object.entries((message as { sections?: Record<string, string | null> }).sections ?? {}))
			sections.set(key, value);
	}
	return [...sections.values()].filter((section): section is string => section !== null).join("\n");
};

const helperCall = (task: string) =>
	fauxAssistantMessage([fauxToolCall("helper", { task }, { id: "call-0" })], { stopReason: "toolUse" });

/**
 * The loop from the incident, replayed: the helper reads the same SKILL.md after every compaction. With the context
 * cap at 1000 tokens each read compacts the child again; after the third read-only compaction the guard must stop the
 * helper, and pi must hear why. The skills hint must drop the skill once it is read, compaction or not.
 */
test("T-helper-compaction-loop: 3 read-only compactions stop the helper; the read skill leaves the hint", {
	timeout: 120_000,
}, async ({ mock }) => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const work = join(dir, "work");
	const skillPath = join(work, "skills", "loopy", "SKILL.md");
	await mkdir(join(work, "skills", "loopy"), { recursive: true });
	await writeFile(skillPath, `---\nname: loopy\ndescription: Loop demo skill\n---\n# loopy\n${words(900)}\n`);

	const seen: { tools: string[]; user: string; system: string }[] = [];
	let reads = 0;
	const parent = (messages: readonly Message[], user: string) => {
		if (user.startsWith("[helper ")) return fauxAssistantMessage(`Parent received: ${user}`);
		if (messages.some((m) => m.role === "toolResult")) return fauxAssistantMessage("Helper started, waiting");
		return helperCall("Read the loopy skill and follow it");
	};
	const child = (messages: readonly Message[], tools: string[], user: string) => {
		seen.push({ tools, user, system: systemText(messages) });
		reads += 1;
		if (reads > 15) return fauxAssistantMessage("gave up reading");
		return fauxAssistantMessage([fauxToolCall("read", { path: skillPath } as never)], { stopReason: "toolUse" });
	};
	const script = (context: { messages: Message[] }) => {
		const messages = context.messages;
		const user = lastUserText(messages);
		if (messages.some((m) => m.role === "system" && textOf(m as never).includes("context summarization assistant"))) {
			return fauxAssistantMessage("Summary: the helper re-read the loopy skill again and again.");
		}
		const tools = toolNames(messages);
		return tools.includes("helper") ? parent(messages, user) : child(messages, tools, user);
	};
	const faux: FauxProviderHandle = newFaux();
	faux.setResponses(Array.from({ length: 200 }, () => script));
	const port = new FakeTelegram();
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: { PI_PLUGINS: "skills, helpers", PI_CONTEXT_CAP: "1000" },
		deps: { pluginEnv: { HOME: dir } },
	});
	cleanups.push(() => t.close());
	const root = await t.agent.harness.root(BG);
	const abort = root.abort;
	mock.method(
		Object.getPrototypeOf(root),
		"abort",
		async function (this: typeof root, ...args: Parameters<typeof abort>) {
			const late = await this.submit({ type: "input", whenBusy: "followUp", content: "check the diagram" }, BG);
			assert.equal((await late.status(BG)).status, "queued");
			const result = await abort.apply(this, args);
			assert.equal((await late.wait(BG)).status, "unanswered");
			return result;
		},
	);
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "go"));

	const answer = await waitFor(() => port.textsIn(CHAT).find((text) => text.startsWith("Parent received: [helper ")), {
		what: "the helper's report",
		timeoutMs: 90_000,
	});
	assert.match(answer, /\[helper h\d+ interrupted\] The helper was stopped: 3 compactions in a row without progress/);
	await waitFor(
		() => port.textsIn(CHAT).some((text) => text.includes("Dropped without an answer (1): «check the diagram»")),
		{
			what: "withdrawn helper input reported to the owner",
		},
	);
	assert.ok(reads <= 15, `the guard stopped the loop before the script gave up (reads: ${reads})`);

	// The acceptance conversation really compacted at least three times.
	const childConv = (await t.agent.harness.commit((tx) => tx.scanConversations({}, 100), BG)).items.find(
		(record) => record.owner !== undefined,
	);
	assert.ok(childConv, "the helper's child conversation");
	const entries = await t.agent.harness.commit(
		(tx) => tx.scanEntries({ conversationId: childConv.id, order: "ascending" }, 500),
		BG,
	);
	const compactions = entries.items.filter((entry) => CompactionEntry.is(entry)).length;
	assert.ok(compactions >= 3, `expected at least 3 compactions, got ${compactions}`);

	// Once read, the skill leaves the hint: later requests show the note instead of its line, across compactions.
	assert.ok(seen.length > 0, "child requests seen");
	assert.ok(seen[0]?.system.includes("- loopy: Loop demo skill"), "the first request still lists the skill");
	const later = seen.slice(1);
	assert.ok(later.length > 0, "requests after the first read");
	for (const request of later) {
		assert.ok(!request.system.includes("- loopy: Loop demo skill"), "the read skill is not hinted again");
	}
	assert.ok(
		later.some(
			(request) => request.system.includes("Already read in this conversation") && request.system.includes("loopy"),
		),
		"the note names the read skill",
	);
});

/**
 * Acceptance regression: the guard is not tied to a successful read. Every round adds a large assistant message and an
 * erroring read; three compactions later the helper must still stop with the guard's reason.
 */
test("T-helper-compaction-loop-error-reads: read errors do not hide the compaction loop", {
	timeout: 120_000,
}, async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const work = join(dir, "work");
	const missing = join(work, "skills", "loopy", "SKILL.md.missing");
	await mkdir(join(work, "skills", "loopy"), { recursive: true });
	await writeFile(
		join(work, "skills", "loopy", "SKILL.md"),
		"---\nname: loopy\ndescription: Loop demo skill\n---\n# loopy\n",
	);

	let reads = 0;
	const parent = (messages: readonly Message[], user: string) => {
		if (user.startsWith("[helper ")) return fauxAssistantMessage(`Parent received: ${user}`);
		if (messages.some((m) => m.role === "toolResult")) return fauxAssistantMessage("Helper started, waiting");
		return helperCall("Read the missing skill and follow it");
	};
	const child = () => {
		reads += 1;
		if (reads > 15) return fauxAssistantMessage("gave up reading");
		return fauxAssistantMessage(
			[{ type: "text", text: words(1400) }, fauxToolCall("read", { path: missing } as never)],
			{ stopReason: "toolUse" },
		);
	};
	const script = (context: { messages: Message[] }) => {
		const messages = context.messages;
		const user = lastUserText(messages);
		if (messages.some((m) => m.role === "system" && textOf(m as never).includes("context summarization assistant"))) {
			return fauxAssistantMessage("Summary: failing reads repeated.");
		}
		return toolNames(messages).includes("helper") ? parent(messages, user) : child();
	};
	const faux: FauxProviderHandle = newFaux();
	faux.setResponses(Array.from({ length: 200 }, () => script));
	const port = new FakeTelegram();
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: { PI_PLUGINS: "skills, helpers", PI_CONTEXT_CAP: "1000" },
		deps: { pluginEnv: { HOME: dir } },
	});
	cleanups.push(() => t.close());
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "go"));

	const answer = await waitFor(() => port.textsIn(CHAT).find((text) => text.startsWith("Parent received: [helper ")), {
		what: "the helper's error-read report",
		timeoutMs: 90_000,
	});
	assert.match(answer, /\[helper h\d+ interrupted\] The helper was stopped: 3 compactions in a row/);
	assert.ok(reads <= 15, `the guard stopped the loop before the script gave up (reads: ${reads})`);
});

/** A SKILL.md read in portions stays in the hint until the portions cover the file. */
test("T-helper-compaction-loop-partial-reads: the hint stays until the skill is fully read", {
	timeout: 120_000,
}, async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const work = join(dir, "work");
	const skillPath = join(work, "skills", "loopy", "SKILL.md");
	await mkdir(join(work, "skills", "loopy"), { recursive: true });
	await writeFile(skillPath, "---\nname: loopy\ndescription: Loop demo skill\n---\n# loopy\nline five\nline six\n");

	const systems: string[] = [];
	const parent = (messages: readonly Message[], user: string) => {
		if (user.startsWith("[helper ")) return fauxAssistantMessage(`Parent received: ${user}`);
		if (messages.some((m) => m.role === "toolResult")) return fauxAssistantMessage("Helper started, waiting");
		return helperCall("Read the loopy skill in portions and follow it");
	};
	const child = (messages: readonly Message[]) => {
		systems.push(systemText(messages));
		const reads = messages.filter((m) => m.role === "toolResult" && m.toolName === "read").length;
		if (reads === 0)
			return fauxAssistantMessage([fauxToolCall("read", { path: skillPath, limit: 1 } as never)], {
				stopReason: "toolUse",
			});
		if (reads === 1)
			return fauxAssistantMessage([fauxToolCall("read", { path: skillPath, offset: 2 } as never)], {
				stopReason: "toolUse",
			});
		return fauxAssistantMessage("done reading");
	};
	const script = (context: { messages: Message[] }) => {
		const messages = context.messages;
		const user = lastUserText(messages);
		if (messages.some((m) => m.role === "system" && textOf(m as never).includes("context summarization assistant"))) {
			return fauxAssistantMessage("Summary: portions.");
		}
		return toolNames(messages).includes("helper") ? parent(messages, user) : child(messages);
	};
	const faux: FauxProviderHandle = newFaux();
	faux.setResponses(Array.from({ length: 100 }, () => script));
	const port = new FakeTelegram();
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: { PI_PLUGINS: "skills, helpers", PI_CONTEXT_CAP: "100000" },
		deps: { pluginEnv: { HOME: dir } },
	});
	cleanups.push(() => t.close());
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "go"));

	await waitFor(() => port.textsIn(CHAT).find((text) => text.startsWith("Parent received: [helper ")), {
		what: "the portion reader's report",
		timeoutMs: 90_000,
	});
	assert.ok(systems.length >= 3, `expected at least three child requests, got ${systems.length}`);
	assert.ok(systems[0]?.includes("- loopy: Loop demo skill"), "the first request lists the skill");
	assert.ok(systems[1]?.includes("- loopy: Loop demo skill"), "a partial read keeps the skill in the hint");
	assert.ok(!systems[2]?.includes("- loopy: Loop demo skill"), "the completed portions remove the skill from the hint");
	assert.ok(systems[2]?.includes("Already read in this conversation"), "the completed read is named in the note");
});

/** A read in pi's own conversation must not change the skills hint: the filter is a helper-child concern only. */
test("T-helper-compaction-loop-scope: pi's own read does not hide a skill", { timeout: 120_000 }, async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const work = join(dir, "work");
	const skillPath = join(work, "skills", "loopy", "SKILL.md");
	await mkdir(join(work, "skills", "loopy"), { recursive: true });
	await writeFile(skillPath, "---\nname: loopy\ndescription: Loop demo skill\n---\n# loopy\n");

	const systems: string[] = [];
	const script = (context: { messages: Message[] }) => {
		const messages = context.messages;
		systems.push(systemText(messages));
		if (messages.some((m) => m.role === "toolResult" && m.toolName === "read")) {
			return fauxAssistantMessage("read done");
		}
		return fauxAssistantMessage([fauxToolCall("read", { path: skillPath } as never)], { stopReason: "toolUse" });
	};
	const faux: FauxProviderHandle = newFaux();
	faux.setResponses(Array.from({ length: 50 }, () => script));
	const port = new FakeTelegram();
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: { PI_PLUGINS: "skills", PI_CONTEXT_CAP: "100000" },
		deps: { pluginEnv: { HOME: dir } },
	});
	cleanups.push(() => t.close());
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "go"));

	await waitFor(() => port.textsIn(CHAT).find((text) => text === "read done"), { what: "pi's answer" });
	assert.ok(systems.length >= 2, `expected the request after read, got ${systems.length}`);
	assert.ok(systems.at(-1)?.includes("- loopy: Loop demo skill"), "pi's own read leaves the hint unchanged");
});

/** P1: a full read through the read tool's Unicode-space fallback counts as read and survives compactions. */
test("a Unicode-space SKILL.md read leaves the hint after compactions", {
	timeout: 120_000,
}, async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const work = join(dir, "work");
	const skillPath = join(work, "skills", "loopy skill", "SKILL.md");
	await mkdir(join(work, "skills", "loopy skill"), { recursive: true });
	await writeFile(skillPath, `---\nname: loopy\ndescription: Loop demo skill\n---\n# loopy\n${words(900)}\n`);
	const typedPath = skillPath.replace(/ /g, "\u202F");

	const seen: { tools: string[]; user: string; system: string }[] = [];
	let reads = 0;
	const parent = (messages: readonly Message[], user: string) => {
		if (user.startsWith("[helper ")) return fauxAssistantMessage(`Parent received: ${user}`);
		if (messages.some((m) => m.role === "toolResult")) return fauxAssistantMessage("Helper started, waiting");
		return helperCall("Read the loopy skill and follow it");
	};
	const child = (messages: readonly Message[], tools: string[], user: string) => {
		seen.push({ tools, user, system: systemText(messages) });
		reads += 1;
		if (reads > 15) return fauxAssistantMessage("gave up reading");
		return fauxAssistantMessage([fauxToolCall("read", { path: typedPath } as never)], { stopReason: "toolUse" });
	};
	const script = (context: { messages: Message[] }) => {
		const messages = context.messages;
		const user = lastUserText(messages);
		if (messages.some((m) => m.role === "system" && textOf(m as never).includes("context summarization assistant"))) {
			return fauxAssistantMessage("Summary: the helper re-read the loopy skill again and again.");
		}
		const tools = toolNames(messages);
		return tools.includes("helper") ? parent(messages, user) : child(messages, tools, user);
	};
	const faux: FauxProviderHandle = newFaux();
	faux.setResponses(Array.from({ length: 200 }, () => script));
	const port = new FakeTelegram();
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: { PI_PLUGINS: "skills, helpers", PI_CONTEXT_CAP: "1000" },
		deps: { pluginEnv: { HOME: dir } },
	});
	cleanups.push(() => t.close());
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "go"));

	const answer = await waitFor(() => port.textsIn(CHAT).find((text) => text.startsWith("Parent received: [helper ")), {
		what: "the Unicode-space path helper's report",
		timeoutMs: 90_000,
	});
	assert.match(answer, /\[helper h\d+ interrupted\] The helper was stopped: 3 compactions in a row/);
	assert.ok(reads <= 15, `the guard stopped the loop before the script gave up (reads: ${reads})`);

	const childConv = (await t.agent.harness.commit((tx) => tx.scanConversations({}, 100), BG)).items.find(
		(record) => record.owner !== undefined,
	);
	assert.ok(childConv, "the helper's child conversation");
	const entries = await t.agent.harness.commit(
		(tx) => tx.scanEntries({ conversationId: childConv.id, order: "ascending" }, 500),
		BG,
	);
	const compactions = entries.items.filter((entry) => CompactionEntry.is(entry)).length;
	assert.ok(compactions >= 3, `expected at least 3 compactions, got ${compactions}`);

	assert.ok(seen.length > 0, "child requests seen");
	assert.ok(seen[0]?.system.includes("- loopy: Loop demo skill"), "the first request still lists the skill");
	const later = seen.slice(1);
	assert.ok(later.length > 0, "requests after the first @ path read");
	for (const request of later) {
		assert.ok(
			!request.system.includes("- loopy: Loop demo skill"),
			"the skill read through Unicode spaces is not hinted again",
		);
	}
	assert.ok(
		later.some(
			(request) => request.system.includes("Already read in this conversation") && request.system.includes("loopy"),
		),
		"the note names the skill read through Unicode spaces",
	);
});

/** P2: when the first selected line itself is cut by the byte limit, no complete line was shown, so nothing is counted. */
test("T1775-P2-byte-truncated-first-line: a byte-cut line does not complete the skill", {
	timeout: 120_000,
}, async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const work = join(dir, "work");
	const skillPath = join(work, "skills", "loopy", "SKILL.md");
	await mkdir(join(work, "skills", "loopy"), { recursive: true });
	const longLine = "x".repeat(51_300);
	await writeFile(skillPath, `---\nname: loopy\ndescription: Loop demo skill\n---\n${longLine}\ntail line\n`);

	const systems: string[] = [];
	const parent = (messages: readonly Message[], user: string) => {
		if (user.startsWith("[helper ")) return fauxAssistantMessage(`Parent received: ${user}`);
		if (messages.some((m) => m.role === "toolResult")) return fauxAssistantMessage("Helper started, waiting");
		return helperCall("Read the loopy skill in portions and follow it");
	};
	const child = (messages: readonly Message[]) => {
		systems.push(systemText(messages));
		const reads = messages.filter((m) => m.role === "toolResult" && m.toolName === "read").length;
		if (reads === 0)
			return fauxAssistantMessage([fauxToolCall("read", { path: skillPath, limit: 4 } as never)], {
				stopReason: "toolUse",
			});
		if (reads === 1)
			return fauxAssistantMessage([fauxToolCall("read", { path: skillPath, offset: 5 } as never)], {
				stopReason: "toolUse",
			});
		return fauxAssistantMessage("done reading");
	};
	const script = (context: { messages: Message[] }) => {
		const messages = context.messages;
		const user = lastUserText(messages);
		if (messages.some((m) => m.role === "system" && textOf(m as never).includes("context summarization assistant"))) {
			return fauxAssistantMessage("Summary: byte truncation.");
		}
		return toolNames(messages).includes("helper") ? parent(messages, user) : child(messages);
	};
	const faux: FauxProviderHandle = newFaux();
	faux.setResponses(Array.from({ length: 100 }, () => script));
	const port = new FakeTelegram();
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: { PI_PLUGINS: "skills, helpers", PI_CONTEXT_CAP: "100000" },
		deps: { pluginEnv: { HOME: dir } },
	});
	cleanups.push(() => t.close());
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "go"));

	await waitFor(() => port.textsIn(CHAT).find((text) => text.startsWith("Parent received: [helper ")), {
		what: "the byte-truncated reader's report",
		timeoutMs: 90_000,
	});
	assert.ok(systems.length >= 3, `expected at least three child requests, got ${systems.length}`);
	assert.ok(systems[0]?.includes("- loopy: Loop demo skill"), "the first request lists the skill");
	assert.ok(systems[1]?.includes("- loopy: Loop demo skill"), "the frontmatter portion keeps the skill in the hint");
	assert.ok(
		systems[2]?.includes("- loopy: Loop demo skill"),
		"a first line cut by the byte limit does not count the rest of the file",
	);
});

type Probe = "compaction" | "write" | "edit" | "bash-cat" | "answer";

async function helperOwnedConversation(t: Awaited<ReturnType<typeof startTestAgent>>) {
	const root = await t.agent.harness.root(BG);
	return await t.agent.harness.commit(async (tx) => {
		const taskId = await tx.createTask(
			createHelperTask(new Set([CHAT])),
			{ task: "probe" },
			{
				ownership: { kind: "conversation" },
				conversationId: root.id,
				background: true,
			},
		);
		const child = await tx.createConversation({ ownership: { kind: "task", taskId } });
		return child.id;
	}, BG);
}

async function appendCompaction(tx: Tx, conversationId: ConversationId, head: EntryId): Promise<void> {
	await tx.appendEntry(CompactionEntry, conversationId, {
		head,
		data: { reason: "threshold" },
		model: [{ role: "user", content: "compacted", timestamp: 1 }],
	});
}

async function appendAnswer(tx: Tx, conversationId: ConversationId): Promise<void> {
	await tx.appendEntry(AssistantEntry, conversationId, {
		model: [{ role: "assistant", content: [], timestamp: 1 } as never],
	});
}

async function appendToolProbe(tx: Tx, conversationId: ConversationId, probe: Probe, call: number): Promise<void> {
	const toolName = probe === "bash-cat" ? "bash" : probe;
	const args = probe === "bash-cat" ? { command: "cat SKILL.md" } : { path: "probe.txt" };
	await tx.appendEntry(AssistantEntry, conversationId, {
		model: [
			{
				role: "assistant",
				content: [{ type: "toolCall", id: `probe-${call}`, name: toolName, arguments: args as never }],
				timestamp: 1,
			} as never,
		],
	});
	await tx.appendEntry(ToolResultEntry, conversationId, {
		data: { diagnostics: [] },
		model: [
			{
				role: "toolResult",
				toolCallId: `probe-${call}`,
				toolName,
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 1,
			},
		],
	});
}

async function appendProbeEntries(
	t: Awaited<ReturnType<typeof startTestAgent>>,
	conversationId: ConversationId,
	probes: readonly Probe[],
): Promise<void> {
	await t.agent.harness.commit(async (tx) => {
		const base = await tx.appendEntry(UserEntry, conversationId, {
			model: [{ role: "user", content: "probe", timestamp: 1 }],
		});
		let calls = 0;
		for (const probe of probes) {
			if (probe === "compaction") await appendCompaction(tx, conversationId, base.id);
			else if (probe === "answer") await appendAnswer(tx, conversationId);
			else {
				calls += 1;
				await appendToolProbe(tx, conversationId, probe, calls);
			}
		}
		return undefined;
	}, BG);
}

/** Compactions themselves complete as entries; no read call is needed for the guard to see three read-only compactions. */
test("T-helper-compaction-loop-no-tools: completed compactions without tools stop the helper", {
	timeout: 120_000,
}, async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const faux: FauxProviderHandle = newFaux();
	faux.setResponses([untilAborted]);
	const port = new FakeTelegram();
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: { PI_PLUGINS: "skills, helpers", PI_CONTEXT_CAP: "100000" },
		deps: { pluginEnv: { HOME: dir } },
	});
	cleanups.push(() => t.close());
	const childId = await helperOwnedConversation(t);

	await appendProbeEntries(t, childId, ["compaction", "compaction", "compaction"]);

	const stopped = await waitFor(async () => (await t.agent.harness.snapshot(SkillReads, childId, BG))?.stopped, {
		what: "the guard stop after three tool-less compactions",
	});
	assert.match(stopped, /3 compactions in a row without progress/);
});

/** Repeating an already seen bash result across compactions stops the helper. */
test("T1826-bash-cat-loop: repeating the same bash output does not reset the compaction run", {
	timeout: 120_000,
}, async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const faux: FauxProviderHandle = newFaux();
	faux.setResponses([untilAborted]);
	const port = new FakeTelegram();
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: { PI_PLUGINS: "skills, helpers", PI_CONTEXT_CAP: "100000" },
		deps: { pluginEnv: { HOME: dir } },
	});
	cleanups.push(() => t.close());
	const childId = await helperOwnedConversation(t);

	await appendProbeEntries(t, childId, ["bash-cat", "compaction", "bash-cat", "compaction", "bash-cat", "compaction"]);

	const stopped = await waitFor(async () => (await t.agent.harness.snapshot(SkillReads, childId, BG))?.stopped, {
		what: "the guard stop after compactions separated by bash cat",
	});
	assert.match(stopped, /3 compactions in a row without progress/);
});

/** A write is the way out of the loop: it resets the run, so two later compactions do not yet stop the helper. */
test("T1826-write-resets-loop: a write inside the loop resets the compaction run", { timeout: 120_000 }, async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const faux: FauxProviderHandle = newFaux();
	faux.setResponses([untilAborted]);
	const port = new FakeTelegram();
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: { PI_PLUGINS: "skills, helpers", PI_CONTEXT_CAP: "100000" },
		deps: { pluginEnv: { HOME: dir } },
	});
	cleanups.push(() => t.close());
	const childId = await helperOwnedConversation(t);

	await appendProbeEntries(t, childId, [
		"compaction",
		"compaction",
		"compaction",
		"write",
		"compaction",
		"bash-cat",
		"compaction",
	]);
	await sleep(700);

	assert.equal((await t.agent.harness.snapshot(SkillReads, childId, BG))?.stopped, undefined);
});

/** Ordinary sparse compactions with edits and many ordinary answers neither form a run nor cross the density limit. */
test("T1826-normal-edits: sparse compactions with productive edits do not stop the helper", {
	timeout: 120_000,
}, async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const faux: FauxProviderHandle = newFaux();
	faux.setResponses([untilAborted]);
	const port = new FakeTelegram();
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: { PI_PLUGINS: "skills, helpers", PI_CONTEXT_CAP: "100000" },
		deps: { pluginEnv: { HOME: dir } },
	});
	cleanups.push(() => t.close());
	const childId = await helperOwnedConversation(t);
	const answers = Array.from({ length: 8 }, () => "answer" as const);
	await appendProbeEntries(t, childId, [
		...answers,
		"compaction",
		"edit",
		...answers,
		"compaction",
		"edit",
		...answers,
		"compaction",
		"edit",
		...answers,
	]);
	await sleep(700);

	assert.equal((await t.agent.harness.snapshot(SkillReads, childId, BG))?.stopped, undefined);
});

/** Writes reset the run, but ten compactions among ten answers independently expose the spend loop. */
test("T1826-density-loop: ten compactions across ten answers stop even when writes reset the run", {
	timeout: 120_000,
}, async () => {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const faux: FauxProviderHandle = newFaux();
	faux.setResponses([untilAborted]);
	const port = new FakeTelegram();
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: { PI_PLUGINS: "skills, helpers", PI_CONTEXT_CAP: "100000" },
		deps: { pluginEnv: { HOME: dir } },
	});
	cleanups.push(() => t.close());
	const childId = await helperOwnedConversation(t);
	await appendProbeEntries(t, childId, Array.from({ length: 10 }, () => ["write", "compaction"] as const).flat());

	const stopped = await waitFor(async () => (await t.agent.harness.snapshot(SkillReads, childId, BG))?.stopped, {
		what: "the density guard stop",
	});
	assert.match(stopped, /10 compactions across 10 helper answers \(100%, over the 30% limit\)/);
});

type BashLoopResult = {
	answer: string;
	calls: number;
	compactions: number;
};

function git(cwd: string, args: readonly string[]): void {
	execFileSync("git", [...args], { cwd, stdio: "pipe" });
}

async function initRepo(cwd: string, files: Record<string, string>): Promise<void> {
	await mkdir(cwd, { recursive: true });
	git(cwd, ["init"]);
	for (const [name, text] of Object.entries(files)) await writeFile(join(cwd, name), text);
	git(cwd, ["add", "."]);
	git(cwd, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial"]);
}

/** Run a real helper whose only tool call is bash; large cat output makes the child compact under PI_CONTEXT_CAP=1000. */
async function runHelperBashLoop(options: {
	command: string;
	iterations?: number;
	setup?: (dir: string, work: string) => Promise<void>;
}): Promise<BashLoopResult> {
	const { dir, cleanup } = await tempDir();
	cleanups.push(cleanup);
	const work = join(dir, "work");
	await mkdir(work, { recursive: true });
	const big = `${words(1400)}\n`;
	await initRepo(work, { "note.md": big, "git commit notes.md": big });
	await options.setup?.(dir, work);

	let calls = 0;
	const parent = (messages: readonly Message[], user: string) => {
		if (user.startsWith("[helper ")) return fauxAssistantMessage(`Parent received: ${user}`);
		if (messages.some((m) => m.role === "toolResult")) return fauxAssistantMessage("Helper started, waiting");
		return helperCall("Run the shell loop and finish");
	};
	const child = () => {
		calls += 1;
		if (calls > (options.iterations ?? 8)) return fauxAssistantMessage("bash loop done");
		return fauxAssistantMessage([fauxToolCall("bash", { command: options.command } as never)], {
			stopReason: "toolUse",
		});
	};
	const script = (context: { messages: Message[] }) => {
		const messages = context.messages;
		if (messages.some((m) => m.role === "system" && textOf(m as never).includes("context summarization assistant"))) {
			return fauxAssistantMessage("Summary: the helper ran bash after each compaction.");
		}
		return toolNames(messages).includes("helper") ? parent(messages, lastUserText(messages)) : child();
	};
	const faux: FauxProviderHandle = newFaux();
	faux.setResponses(Array.from({ length: 200 }, () => script));
	const port = new FakeTelegram();
	const t = await startTestAgent({
		dir,
		faux,
		port,
		config: { PI_PLUGINS: "skills, helpers", PI_CONTEXT_CAP: "1000" },
		deps: { pluginEnv: { HOME: dir } },
	});
	cleanups.push(() => t.close());
	await t.agent.channel.handleUpdate(textUpdate(CHAT, 1, "go"));

	const answer = await waitFor(() => port.textsIn(CHAT).find((text) => text.startsWith("Parent received: [helper ")), {
		what: "the bash helper's report",
		timeoutMs: 90_000,
	});
	const childConv = (await t.agent.harness.commit((tx) => tx.scanConversations({}, 100), BG)).items.find(
		(record) => record.owner !== undefined,
	);
	assert.ok(childConv, "the bash helper's child conversation");
	const entries = await t.agent.harness.commit(
		(tx) => tx.scanEntries({ conversationId: childConv.id, order: "ascending" }, 500),
		BG,
	);
	const compactions = entries.items.filter((entry) => CompactionEntry.is(entry)).length;
	return { answer, calls, compactions };
}

for (const [name, command] of [
	["plain filename", "cat note.md"],
	["filename containing git commit", "cat 'git commit notes.md'"],
] as const) {
	test(`T1826-real-bash-cat-${name}: cat is read-only even when its filename names git commit`, {
		timeout: 120_000,
	}, async () => {
		const result = await runHelperBashLoop({ command });
		assert.match(
			result.answer,
			/\[helper h\d+ interrupted\] The helper was stopped: 3 compactions in a row without progress/,
		);
		assert.ok(result.compactions >= 3, `expected at least 3 compactions, got ${result.compactions}`);
		assert.ok(result.calls < 8, `the read-only loop was stopped before all iterations (calls: ${result.calls})`);
	});
}

test("T1826-real-git-commit-dry-run: previewing a commit does not reset the run", { timeout: 120_000 }, async () => {
	const result = await runHelperBashLoop({
		command: "git commit --dry-run >/dev/null && cat note.md",
		setup: async (_dir, work) => {
			await writeFile(join(work, "staged.txt"), "staged before the helper started\n");
			git(work, ["add", "staged.txt"]);
		},
	});
	assert.match(
		result.answer,
		/\[helper h\d+ interrupted\] The helper was stopped: 3 compactions in a row without progress/,
	);
	assert.equal(result.compactions, 3);
});

/** An empty commit changes no file, but it is a real commit: it must be a productive record and let work continue. */
test("T1826-real-git-commit: a factual git commit resets the compaction loop", { timeout: 120_000 }, async () => {
	const result = await runHelperBashLoop({
		command:
			"git -c user.name=Test -c user.email=test@example.com commit --allow-empty -m tick >/dev/null && cat note.md",
	});
	assert.match(result.answer, /\[helper h\d+ done\] bash loop done/);
	assert.equal(result.calls, 9);
	assert.ok(result.compactions >= 3, `expected real compactions, got ${result.compactions}`);
});

/** A bash that cd's into a sibling repository and appends to a tracked file changes that tree, not the original cwd. */
test("T1826-real-bash-neighbor-write: a write after cd to a sibling repo resets the compaction loop", {
	timeout: 120_000,
}, async () => {
	const result = await runHelperBashLoop({
		command: "cd ../neighbor && printf 'x\\n' >> note.md && cat note.md",
		setup: async (dir) => {
			await initRepo(join(dir, "neighbor"), { "note.md": `${words(1400)}\n` });
		},
	});
	assert.match(result.answer, /\[helper h\d+ done\] bash loop done/);
	assert.equal(result.calls, 9);
	assert.ok(result.compactions >= 3, `expected real compactions, got ${result.compactions}`);
});
