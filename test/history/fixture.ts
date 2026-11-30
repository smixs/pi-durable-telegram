import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { configureHistory } from "../../src/plugins/history/locale.ts";

/**
 * Entries shaped as the live durable store writes them (keys and nesting copied from the 09.11 snapshot), texts
 * anonymised. Ids are sparse and two conversations interleave, as in the store.
 */
configureHistory({ timeZone: "Etc/GMT-5", owner: "Алекс" });
const T0 = Date.UTC(2026, 10, 1, 9, 0); // 14:00 at UTC+5 (the zone the tests configure)
const user = (id: number, conversationId: number, content: string, minute: number) => ({
	id,
	conversationId,
	record: { kind: "pi.user", id, conversationId, model: [{ role: "user", content, timestamp: T0 + minute * 60_000 }] },
});
const assistant = (id: number, conversationId: number, content: unknown[], minute: number) => ({
	id,
	conversationId,
	record: {
		kind: "pi.assistant",
		id,
		conversationId,
		byTaskId: 900,
		model: [
			{
				role: "assistant",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-x",
				content,
				stopReason: content.some((b) => (b as { type: string }).type === "toolCall") ? "toolUse" : "stop",
				usage: { input: 1, output: 1 },
				timestamp: T0 + minute * 60_000,
			},
		],
	},
});
const result = (id: number, conversationId: number, toolName: string, text: string, minute: number) => ({
	id,
	conversationId,
	record: {
		kind: "pi.tool-result",
		id,
		conversationId,
		byTaskId: 900,
		data: { diagnostics: [] },
		model: [
			{
				role: "toolResult",
				toolCallId: `toolu_${id}`,
				toolName,
				content: [{ type: "text", text }],
				isError: false,
				durationMs: 12,
				timestamp: T0 + minute * 60_000,
			},
		],
	},
});
const system = (id: number, conversationId: number, sections: Record<string, string>, minute: number) => ({
	id,
	conversationId,
	record: {
		kind: "pi.system",
		id,
		conversationId,
		byTaskId: 900,
		model: [{ role: "system", content: "", sections, timestamp: T0 + minute * 60_000 }],
	},
});

export const MAIN = 3;
export const HELPER = 1334;

export const ENTRIES = [
	system(
		10,
		MAIN,
		{ agents_md: "Правила агента: отвечай кратко.", memory_recall: "<memory_recall>вспомнил X</memory_recall>" },
		0,
	),
	user(11, MAIN, "почему на сервере свободно 19 ГБ? ты не прибрался за собой?", 1),
	assistant(
		13,
		MAIN,
		[
			{ type: "thinking", thinking: "секретное рассуждение про диск", thinkingSignature: "sig" },
			{ type: "text", text: "Проверяю диск." },
			{ type: "toolCall", id: "toolu_13", name: "bash", arguments: { command: "df -h /srv\ndu -sh ~/.cache" } },
		],
		2,
	),
	result(15, MAIN, "bash", "Filesystem Size Used Avail\n/dev/sda1 80G 61G 19G", 2),
	user(16, HELPER, "Исследование (только ЧТЕНИЕ): найди все state machines в bz-i4ew.103", 3),
	assistant(17, HELPER, [{ type: "text", text: "Нашёл три автомата состояний." }], 4),
	assistant(20, MAIN, [{ type: "text", text: "Ёмкость диска: свободно 19 ГБ, кэш занимает 12 ГБ." }], 5),
	user(24, MAIN, "[reminder r98715, set Fri 2026-11-06 05:11] Часовой статус по всем проектам", 6),
	user(25, MAIN, "[CTO-сторож] нужна реакция, разберись сразу и до конца: • ждёт ответа", 7),
	user(26, MAIN, "[voice transcript, lang=ru] Сформулирую задачу полностью, ответь мне", 8),
	user(27, MAIN, "[previous request failed: model_error]", 9),
	system(28, MAIN, { agents_md: "Правила агента: отвечай кратко.", cto_gate: "<cto_gate>проверь сам</cto_gate>" }, 9),
	{
		id: 29,
		conversationId: MAIN,
		record: {
			kind: "pi.compaction",
			id: 29,
			conversationId: MAIN,
			byTaskId: 900,
			head: 29,
			data: { reason: "threshold" },
			model: [
				{
					role: "user",
					content: [{ type: "text", text: "The conversation history before this point was compacted: диск чистили" }],
					timestamp: T0 + 10 * 60_000,
				},
			],
		},
	},
	{ id: 31, conversationId: MAIN, record: { kind: "pi.reset", id: 31, conversationId: MAIN, head: 31 } },
	assistant(
		33,
		MAIN,
		[{ type: "toolCall", id: "toolu_33", name: "remind", arguments: { op: "cancel", id: "r41397" } }],
		11,
	),
	result(34, MAIN, "remind", "cancelled r41397, commit 3333beef4282", 11),
	user(35, MAIN, "а теперь отправь отчёт в /Users/someone/dev/pi-memory/REPORT.md", 12),
] as const;

export type Fixture = { dir: string; source: string; index: string; db: DatabaseSync; cleanup(): void };

/** A durable-store-shaped SQLite file with `entries` (the first `count`) and `conversations`. */
export function makeSource(count: number = ENTRIES.length): Fixture {
	const dir = mkdtempSync(join(tmpdir(), "history-test-"));
	const source = join(dir, "durable.sqlite");
	const db = new DatabaseSync(source);
	db.exec(`pragma journal_mode = wal;
		create table conversations (id integer primary key, owner_conversation_id integer, owner_task_id integer, record text not null);
		create table entries (id integer primary key, conversation_id integer not null, head integer, commit_seq integer not null, record text not null);
		insert into conversations values (${MAIN}, null, null, '{"id":${MAIN}}');
		insert into conversations values (${HELPER}, ${MAIN}, 1333, '{"id":${HELPER}}');`);
	append(db, 0, count);
	return {
		dir,
		source,
		index: join(dir, "history-index.sqlite"),
		db,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

/** Writes entries [from, to) of ENTRIES into the source, as the live service would. */
export function append(db: DatabaseSync, from: number, to: number): void {
	const insert = db.prepare(
		"insert into entries (id, conversation_id, head, commit_seq, record) values (?, ?, null, ?, ?)",
	);
	for (const entry of ENTRIES.slice(from, to))
		insert.run(entry.id, entry.conversationId, entry.id * 3, JSON.stringify(entry.record));
}

export const rowOf = (id: number) => {
	const entry = ENTRIES.find((e) => e.id === id);
	if (entry === undefined) throw new Error(`no fixture entry ${id}`);
	return { id: entry.id, conversationId: entry.conversationId, record: JSON.stringify(entry.record) };
};
