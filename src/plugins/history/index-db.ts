import { DatabaseSync, type StatementSync } from "node:sqlite";
import { type Doc, EXTRACT_VERSION, normalize, project, type SourceRow } from "./project.ts";

/** Entries a tool call reads from the source before it answers; the rest waits for the next call. */
export const CALL_BATCH = 500;
/** Every K-th catch-up of a process (the first included) also sweeps the commit_seq watermark, finding (g). */
export const SWEEP_EVERY = 20;

export type BuildOptions = {
	/** FTS5 tokenizer; default `unicode61 remove_diacritics 2`. */
	readonly tokenizer?: string;
	/** FTS5 prefix indexes, such as `"2 3"`; default none. */
	readonly prefix?: string;
	/** K: sweep the commit_seq watermark every K catch-ups of this process; default SWEEP_EVERY. */
	readonly sweepEvery?: number;
};
export type Coverage = {
	/** The last source entry the index has read. */
	readonly cursor: number;
	/** Source entries after the cursor: the tail not yet covered. */
	readonly lag: number;
};
export type Owner = { readonly conversation: number | null; readonly task: number | null };

const DEFAULT_TOKENIZER = "unicode61 remove_diacritics 2";

/** Where a generation's tables live: `main` is what search reads, `next` the one being rebuilt for a new version. */
export type Generation = "main" | "next";
const SUFFIX: Record<Generation, string> = { main: "", next: "_next" };
/** The tables of one generation; `meta` and `conversations` are shared. */
const GENERATION_TABLES = ["docs_fts", "exact", "docs", "section_seen", "cursor"] as const;

function schema(options: BuildOptions, suffix = "", generation = 1): string {
	const tokenizer = (options.tokenizer ?? DEFAULT_TOKENIZER).replaceAll("'", "''");
	const prefix = options.prefix?.trim() ? `, prefix='${options.prefix.replaceAll("'", "''")}'` : "";
	const s = suffix;
	// an index keeps its name through ALTER TABLE RENAME: each staging generation names its own
	const byConversation = s === "" ? "docs_by_conversation" : `docs_by_conversation_g${generation}`;
	return `
create table if not exists meta(key text primary key, value text not null) strict;
create table if not exists cursor${s}(
	singleton integer primary key check (singleton = 1),
	generation integer not null,
	last_entry_id integer not null,
	extract_version integer not null,
	updated_at integer not null,
	swept_seq integer not null default 0
) strict;
create table if not exists docs${s}(
	rowid integer primary key,
	entry_id integer not null,
	conversation_id integer not null,
	ts integer not null,
	kind text not null,
	part text not null,
	origin text,
	author text not null,
	tool text,
	text text not null,
	exact_tokens text not null,
	extract_version integer not null,
	unique (entry_id, part)
) strict;
create index if not exists ${byConversation} on docs${s}(conversation_id, entry_id);
create table if not exists exact${s}(token text not null, doc integer not null, primary key (token, doc)) strict, without rowid;
create table if not exists section_seen${s}(hash text primary key, entry_id integer not null) strict, without rowid;
create table if not exists conversations(id integer primary key, owner_conversation_id integer, owner_task_id integer) strict;
create virtual table if not exists docs_fts${s} using fts5(text, content='', contentless_delete=1, tokenize='${tokenizer}'${prefix});
`;
}

/**
 * The search index: its own SQLite file next to the durable store, which it only reads. The cursor and the documents of
 * a batch commit in one transaction; a document is keyed by (entry, part), so a repeated batch inserts nothing twice.
 * Another extraction version rebuilds into staging tables (`*_next`) while search keeps reading the old generation
 * whole; the batch that catches staging up swaps it in, in the same transaction.
 * Finding (g): pi-durable mints ids before it commits, so an entry can commit after one with a larger id and the id
 * cursor passes it. Every K catch-ups, and always on the swap and at the end of `buildAll`, the same transaction sweeps
 * the source for entries with commit_seq above the watermark and id up to the cursor, inserts them OR IGNORE, and moves
 * the watermark (kept in the cursor row) to the source's max(commit_seq). Proven in `docs/formal/history/HistoryIndex.tla`.
 */
export class HistoryIndex {
	readonly db: DatabaseSync;
	readonly source: DatabaseSync;
	readonly #options: BuildOptions;
	readonly #writers = new Map<Generation, Writers>();
	readonly #owners = new Map<number, Owner>();
	#calls = 0;

	private constructor(db: DatabaseSync, source: DatabaseSync, options: BuildOptions) {
		this.db = db;
		this.source = source;
		this.#options = options;
	}

	#writersOf(generation: Generation): Writers {
		let w = this.#writers.get(generation);
		if (w === undefined) {
			const s = SUFFIX[generation];
			const db = this.db;
			w = {
				insertDoc: db.prepare(
					`insert or ignore into docs${s}(entry_id, conversation_id, ts, kind, part, origin, author, tool, text, exact_tokens, extract_version)
					 values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) returning rowid`,
				),
				insertFts: writer(db, `insert into docs_fts${s}(rowid, text) values (?, ?)`),
				insertExact: writer(db, `insert or ignore into exact${s}(token, doc) values (?, ?)`),
				seen: db.prepare(`insert or ignore into section_seen${s}(hash, entry_id) values (?, ?) returning hash`),
				// never backwards: two processes reading different snapshots commit in either order
				advance: writer(
					db,
					`update cursor${s} set last_entry_id = max(last_entry_id, ?), updated_at = ? where singleton = 1`,
				),
				hasDoc: db.prepare(`select 1 from docs${s} where entry_id = ? limit 1`),
				sweep: writer(db, `update cursor${s} set swept_seq = max(swept_seq, ?) where singleton = 1`),
			};
			this.#writers.set(generation, w);
		}
		return w;
	}

	/** The generation this code writes: main when it is of this extraction version, else staging. */
	#target(): Generation {
		return readCursor(this.db, "")?.v === EXTRACT_VERSION ? "main" : "next";
	}

	/** Opens (or creates) the index; the source is opened read-only. A different extraction version starts over. */
	static open(indexPath: string, sourcePath: string, options: BuildOptions = {}): HistoryIndex {
		const source = new DatabaseSync(sourcePath, { readOnly: true });
		const db = new DatabaseSync(indexPath);
		try {
			db.exec("pragma journal_mode = wal; pragma synchronous = normal; pragma busy_timeout = 5000;");
			prepareSchema(db, options);
			return new HistoryIndex(db, source, options);
		} catch (error) {
			db.close();
			source.close();
			throw error;
		}
	}

	setting(key: string): string | undefined {
		const row = this.db.prepare("select value from meta where key = ?").get(key) as { value: string } | undefined;
		return row?.value;
	}

	/** The published cursor: what search reads covers the source up to here. */
	cursor(): number {
		return (this.db.prepare("select last_entry_id c from cursor").get() as { c: number }).c;
	}

	/** The generation and extraction version of the published tables and of staging, if one is being built. */
	generations(): { main: CursorRow | undefined; next: CursorRow | undefined } {
		const row = (r: CursorState | undefined) => (r === undefined ? undefined : { g: r.g, v: r.v, c: r.c });
		return { main: row(readCursor(this.db, "")), next: row(readCursor(this.db, "_next")) };
	}

	/** The commit_seq watermark of a generation's last sweep, finding (g); undefined when there is no such generation. */
	watermark(generation: Generation = "main"): number | undefined {
		return readCursor(this.db, SUFFIX[generation])?.w;
	}

	coverage(): Coverage {
		const cursor = this.cursor();
		const lag = (this.source.prepare("select count(*) n from entries where id > ?").get(cursor) as { n: number }).n;
		return { cursor, lag };
	}

	owner(conversation: number): Owner {
		if (!this.#owners.has(conversation)) this.#refreshOwners();
		return this.#owners.get(conversation) ?? { conversation: null, task: null };
	}

	#refreshOwners(): void {
		const rows = this.source
			.prepare("select id, owner_conversation_id o, owner_task_id t from conversations")
			.all() as { id: number; o: number | null; t: number | null }[];
		const upsert = writer(
			this.db,
			"insert or replace into conversations(id, owner_conversation_id, owner_task_id) values (?, ?, ?)",
		);
		for (const row of rows) {
			this.#owners.set(row.id, { conversation: row.o, task: row.t });
			upsert.run(row.id, row.o, row.t);
		}
	}

	/**
	 * Reads up to `max` source entries after the cursor of the generation this code writes and commits them with the
	 * new cursor in one transaction. When that is staging and the read reached the end of the source, the same
	 * transaction swaps staging in for the published generation. Returns the cursor of the generation written.
	 */
	catchUp(max: number = CALL_BATCH, now: number = Date.now()): { entries: number; docs: number; cursor: number } {
		const every = Math.max(1, this.#options.sweepEvery ?? SWEEP_EVERY);
		const sweep = this.#calls++ % every === 0;
		const target = this.#target();
		const read = this.#cursorToWrite(target);
		const rows = this.source
			.prepare("select id, conversation_id conversationId, record from entries where id > ? order by id limit ?")
			.all(read.c, max) as SourceRow[];
		if (rows.length === 0 && target === "main" && !sweep) return { entries: 0, docs: 0, cursor: read.c };
		if (rows.length > 0) this.#refreshOwners();
		this.db.exec("begin immediate");
		try {
			const step = this.#commitBatch(target, read, rows, rows.length < max, sweep, now);
			if (step === undefined) {
				this.db.exec("rollback");
				return { entries: 0, docs: 0, cursor: this.cursor() };
			}
			this.db.exec("commit");
			if (step.published) this.#writers.clear();
			return { entries: rows.length, docs: step.docs, cursor: step.cursor };
		} catch (error) {
			this.db.exec("rollback");
			throw error;
		}
	}

	/**
	 * Inside the batch transaction. Undefined when another process published, replaced staging or swept after the read:
	 * the caller drops the batch and the next call reads again (a batch read before a sweep could move the cursor past
	 * an entry that sweep could not yet reach).
	 */
	#commitBatch(
		target: Generation,
		read: CursorState,
		rows: readonly SourceRow[],
		atEnd: boolean,
		sweep: boolean,
		now: number,
	): { docs: number; cursor: number; published: boolean } | undefined {
		const held = readCursor(this.db, SUFFIX[target]);
		if (this.#target() !== target || held?.g !== read.g || held?.w !== read.w) return undefined;
		const step = this.#store(target, rows, now);
		const published = target === "next" && atEnd && step.cursor >= (readCursor(this.db, "")?.c ?? 0);
		if (sweep || published) step.docs += this.#sweep(target);
		if (published) publish(this.db, this.#options);
		return { ...step, published };
	}

	/** The cursor of the generation this code writes; staging of another version, or none, is (re)created first. */
	#cursorToWrite(target: Generation): CursorState {
		let read = readCursor(this.db, SUFFIX[target]);
		if (target === "next" && read?.v !== EXTRACT_VERSION) {
			prepareSchema(this.db, this.#options);
			read = readCursor(this.db, SUFFIX[target]);
		}
		if (read === undefined) throw new Error(`history index: no cursor for ${target}`);
		return read;
	}

	/**
	 * Inside the batch transaction, after the cursor moved: every source entry with commit_seq above the watermark and id
	 * up to the cursor that has no document yet is projected (OR IGNORE); the watermark moves to the max commit_seq read.
	 * One full scan of `entries` (no index on commit_seq in the source). Returns the documents written.
	 */
	#sweep(target: Generation): number {
		const at = readCursor(this.db, SUFFIX[target]);
		if (at === undefined) return 0;
		const later = this.source.prepare("select id, commit_seq s from entries where commit_seq > ?").all(at.w) as {
			id: number;
			s: number;
		}[];
		if (later.length === 0) return 0;
		const w = this.#writersOf(target);
		const missing = later.filter(({ id }) => id <= at.c && w.hasDoc.get(id) === undefined);
		let docs = 0;
		if (missing.length > 0) {
			this.#refreshOwners();
			const entry = this.source.prepare("select id, conversation_id conversationId, record from entries where id = ?");
			for (const { id } of missing) {
				const row = entry.get(id) as SourceRow | undefined;
				if (row !== undefined) docs += this.#write(w, row);
			}
		}
		w.sweep.run(later.reduce((top, { s }) => Math.max(top, s), at.w));
		return docs;
	}

	/** A sweep on its own transaction: what `buildAll` ends with. Returns the documents written. */
	sweep(): number {
		this.db.exec("begin immediate");
		try {
			const docs = this.#sweep(this.#target());
			this.db.exec("commit");
			return docs;
		} catch (error) {
			this.db.exec("rollback");
			throw error;
		}
	}

	/** Inside the batch transaction: the documents, then the cursor, never backwards. */
	#store(target: Generation, rows: readonly SourceRow[], now: number): { docs: number; cursor: number } {
		const w = this.#writersOf(target);
		let docs = 0;
		for (const row of rows) docs += this.#write(w, row);
		const last = rows.at(-1);
		if (last !== undefined) w.advance.run(last.id, now);
		return { docs, cursor: readCursor(this.db, SUFFIX[target])?.c ?? 0 };
	}

	#write(w: Writers, row: SourceRow): number {
		const helper = (this.#owners.get(row.conversationId)?.conversation ?? null) !== null;
		const seenSection = (hash: string) => w.seen.get(hash, row.id) === undefined;
		let written = 0;
		for (const doc of project(row, { helper, seenSection })) if (this.#insert(w, doc)) written++;
		return written;
	}

	#insert(w: Writers, doc: Doc): boolean {
		const inserted = w.insertDoc.get(
			doc.entryId,
			doc.conversationId,
			doc.ts,
			doc.kind,
			doc.part,
			doc.origin,
			doc.author,
			doc.tool,
			doc.text,
			doc.exact.join(" "),
			EXTRACT_VERSION,
		) as { rowid: number } | undefined;
		if (inserted === undefined) return false;
		w.insertFts.run(inserted.rowid, normalize(doc.text));
		for (const token of doc.exact) w.insertExact.run(token, inserted.rowid);
		return true;
	}

	/** Reads the whole source, then sweeps the watermark: what `build-index` runs. */
	buildAll(batch = 5_000, onBatch?: (cursor: number, docs: number) => void): number {
		let total = 0;
		for (;;) {
			const step = this.catchUp(batch);
			if (step.entries === 0) return total + step.docs + this.sweep();
			total += step.docs;
			onBatch?.(step.cursor, total);
		}
	}

	/** Forgets every published document after `entryId` and moves the cursor back: an index that is behind, for lag checks. */
	rewind(entryId: number): void {
		this.db.exec("begin immediate");
		try {
			const later = "select rowid from docs where entry_id > ?";
			writer(this.db, `delete from docs_fts where rowid in (${later})`).run(entryId);
			writer(this.db, `delete from exact where doc in (${later})`).run(entryId);
			writer(this.db, "delete from docs where entry_id > ?").run(entryId);
			writer(this.db, "delete from section_seen where entry_id > ?").run(entryId);
			writer(this.db, "update cursor set last_entry_id = ?, updated_at = ? where singleton = 1").run(
				entryId,
				Date.now(),
			);
			this.db.exec("commit");
		} catch (error) {
			this.db.exec("rollback");
			throw error;
		}
	}

	close(): void {
		if (this.db.isOpen) this.db.close();
		if (this.source.isOpen) this.source.close();
	}
}

/**
 * A statement run for its effect. Its result reports the connection's last insert rowid, which after an FTS5
 * contentless delete exceeds 2^53: read as BigInt so it never throws.
 */
function writer(db: DatabaseSync, sql: string): StatementSync {
	const statement = db.prepare(sql);
	statement.setReadBigInts(true);
	return statement;
}

/** g: generation, v: extraction version, c: last entry id read. */
export type CursorRow = { readonly g: number; readonly v: number; readonly c: number };
/** The cursor row with w: the commit_seq watermark of the generation's last sweep. */
type CursorState = CursorRow & { readonly w: number };
type Writers = {
	readonly insertDoc: StatementSync;
	readonly insertFts: StatementSync;
	readonly insertExact: StatementSync;
	readonly seen: StatementSync;
	readonly advance: StatementSync;
	readonly hasDoc: StatementSync;
	readonly sweep: StatementSync;
};

/** The cursor row of the main (`""`) or staging (`"_next"`) generation; undefined when there is none. */
function readCursor(db: DatabaseSync, suffix: string): CursorState | undefined {
	const exists = db.prepare("select 1 from sqlite_master where type = 'table' and name = ?").get(`cursor${suffix}`);
	if (exists === undefined) return undefined;
	const row = db
		.prepare(`select generation g, extract_version v, last_entry_id c, swept_seq w from cursor${suffix}`)
		.get() as CursorState | undefined;
	return row === undefined ? undefined : { g: row.g, v: row.v, c: row.c, w: row.w };
}

function writeMeta(db: DatabaseSync, options: BuildOptions): void {
	const meta = db.prepare("insert or replace into meta(key, value) values (?, ?)");
	meta.run("tokenizer", options.tokenizer ?? DEFAULT_TOKENIZER);
	meta.run("prefix", options.prefix ?? "");
}

/**
 * One transaction. A new index file gets the main generation. An index of another extraction version keeps it for
 * search and gets staging of this version, unless staging of this version is already there (a rebuild resumes).
 */
function prepareSchema(db: DatabaseSync, options: BuildOptions): void {
	db.exec("begin immediate");
	try {
		addWatermark(db);
		const main = readCursor(db, "");
		if (main === undefined) {
			db.exec(schema(options));
			db.prepare(
				"insert or replace into cursor(singleton, generation, last_entry_id, extract_version, updated_at) values (1, 1, 0, ?, ?)",
			).run(EXTRACT_VERSION, Date.now());
			writeMeta(db, options);
		} else if (main.v !== EXTRACT_VERSION) {
			const next = readCursor(db, "_next");
			if (next?.v !== EXTRACT_VERSION) {
				for (const table of GENERATION_TABLES) db.exec(`drop table if exists ${table}_next`);
				const generation = Math.max(main.g, next?.g ?? 0) + 1;
				db.exec(schema(options, "_next", generation));
				db.prepare(
					"insert into cursor_next(singleton, generation, last_entry_id, extract_version, updated_at) values (1, ?, 0, ?, ?)",
				).run(generation, EXTRACT_VERSION, Date.now());
			}
		}
		db.exec("commit");
	} catch (error) {
		db.exec("rollback");
		throw error;
	}
}

/** An index built before (g) has no watermark column: it gets one at 0, so the first sweep reads every entry. */
function addWatermark(db: DatabaseSync): void {
	for (const suffix of Object.values(SUFFIX)) {
		const table = `cursor${suffix}`;
		if (db.prepare("select 1 from sqlite_master where type = 'table' and name = ?").get(table) === undefined) continue;
		const columns = db.prepare(`select name from pragma_table_info('${table}')`).all() as { name: string }[];
		if (!columns.some((c) => c.name === "swept_seq"))
			db.exec(`alter table ${table} add column swept_seq integer not null default 0`);
	}
}

/** Inside the caller's transaction: staging replaces the published generation. */
function publish(db: DatabaseSync, options: BuildOptions): void {
	for (const table of GENERATION_TABLES) db.exec(`drop table ${table}`);
	for (const table of GENERATION_TABLES) db.exec(`alter table ${table}_next rename to ${table}`);
	writeMeta(db, options);
}
