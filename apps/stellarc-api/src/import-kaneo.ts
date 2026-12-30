import { randomUUID } from "node:crypto";
import { Schema } from "effect";
import type { Row, Sql, TransactionSql } from "postgres";
import { Id } from "../../../packages/contracts/src/tracker";

/**
 * The one-time import of a Kaneo database (ADR 0014, section 2): boards, tickets
 * and what hangs on them. Orgs and people are Stellarc Auth's and are imported
 * there first; its answer says who is who here.
 *
 * `import_source` holds the Kaneo row's id, and `identity_import` a digest of
 * what the import wrote. So a second run knows a row that is still as it was
 * written, which it may update, from one that somebody changed or deleted here,
 * which it leaves alone.
 *
 * ponytail: an org's rows are held in memory, and names or ticket numbers that
 * swap between two imported rows from one run to the next fail that org's run.
 */

type Tx = TransactionSql;
type Catalog = Map<string, Map<string, { type: string; standard: string }>>;

/** From one Kaneo table into one of ours. `read` is the sum of the other four. */
export type Line = {
	from: string;
	to: string;
	read: number;
	created: number;
	updated: number;
	unchanged: number;
	leftOut: number;
	/** Why rows were left out, and which. */
	why: Record<string, string[]>;
	/** What is not as it was in Kaneo in rows that did come across. */
	notes: Record<string, string[]>;
	/** Columns without a place here, and how many rows had something in them. */
	noHome: Record<string, number>;
};
export type Report = {
	dryRun: boolean;
	orgs: {
		ext: string;
		id: string;
		lines: Line[];
		/** People who are not on the map, and how often they are named. */
		strangers: Record<string, number>;
		/** Why nothing of this org came across. */
		error?: string;
	}[];
	/** Orgs that are not on the map. */
	missing: { ext: string; slug: string; boards: number; tickets: number }[];
	/** Tables that are not imported, counted over the whole Kaneo database. */
	tables: { table: string; rows: number; reason: string }[];
};
export type IdMap = { orgs: Map<string, string>; users: Map<string, string> };

const OF_BOARD =
	"JOIN board b ON b.id = x.board_id WHERE b.organization_id = $1";
const OF_TASK =
	"JOIN task t ON t.id = x.task_id JOIN board b ON b.id = t.board_id WHERE b.organization_id = $1";
const OF_ORG = "WHERE x.organization_id = $1";
/** Of each imported table, how a row leads to its org and which columns have a
 * place here. All others are counted and named. */
const SOURCES: Record<string, { of: string; columns: string }> = {
	board: {
		of: OF_ORG,
		columns:
			"id organization_id slug name description created_at archived_at last_task_number org_privilege",
	},
	column: {
		of: OF_BOARD,
		columns: "id board_id name slug position color created_at",
	},
	milestone: {
		of: OF_BOARD,
		columns:
			"id board_id name description due_date completed_at created_at updated_at",
	},
	task: {
		of: OF_BOARD,
		columns:
			"id board_id position number title description status priority due_date created_at assignee_id column_id start_date updated_at deleted_at archived_at milestone_id",
	},
	task_relation: {
		// Of either ticket's org, so that one between two orgs is told of.
		of: `WHERE EXISTS (SELECT FROM task t JOIN board b ON b.id = t.board_id
			WHERE t.id IN (x.source_task_id, x.target_task_id) AND b.organization_id = $1)`,
		columns: "id source_task_id target_task_id relation_type created_at",
	},
	label: {
		of: OF_ORG,
		columns: "id organization_id task_id name color created_at",
	},
	task_follower: { of: OF_TASK, columns: "id task_id user_id created_at" },
	activity: {
		of: OF_TASK,
		columns:
			"id task_id type created_at updated_at content user_id external_user_name external_source external_url event_data",
	},
	project: {
		of: OF_ORG,
		columns:
			"id organization_id name summary description created_by created_at updated_at archived_at org_privilege",
	},
	project_board: {
		of: OF_ORG,
		columns: "id organization_id project_id board_id rank created_at",
	},
	resource_grant: {
		of: OF_ORG,
		columns:
			"id organization_id resource_type resource_id user_id team_id privilege created_at",
	},
};

/** Why a table is not imported. One that is in neither list says so. */
const NOT_IMPORTED = new Map(
	Object.entries({
		"about orgs and people: Stellarc Auth's, not this import's":
			"user account session apikey organization organization_member organization_role team team_member invitation user_avatar oidc_team_sync_config",
		"holds tokens or what goes with them: connect it again":
			"integration github_integration github_user_grant github_delegation_state organization_github_installation",
		"later (phase 2)":
			"time_entry task_template workflow_rule data_table data_table_field data_table_row data_table_cell asset external_link",
		"short-lived, or can be made again":
			"device_code verification trial_grant task_reminder_sent user_notification_preference user_notification_org_rule user_notification_org_board",
		"no table for it here yet":
			"repo repo_issue repo_pull_request task_repo_item_link flag_type task_flag notification project_milestone project_ticket project_update project_repo project_table_link board_key_alias project_slug_alias organization_slug_alias",
		"Kaneo shows none of these: its comments are in activity": "comment",
	}).flatMap(([reason, tables]) =>
		tables.split(" ").map((table) => [table, reason] as const),
	),
);

const PRIORITY = new Map(
	Object.entries({
		"no-priority": "none",
		low: "low",
		medium: "medium",
		high: "high",
		urgent: "urgent",
	}),
);
/** A subtask's relation goes from the parent to the child. */
const RELATION = new Map(
	Object.entries({
		blocks: "blocks",
		related: "relates_to",
		subtask: "parent_of",
	}),
);
/** Kaneo's named label colours, as its UI paints them. */
const COLOR = new Map(
	Object.entries({
		gray: "#78716c",
		"dark-gray": "#64748b",
		purple: "#8b5cf6",
		teal: "#059669",
		green: "#16a34a",
		yellow: "#d97706",
		orange: "#ea580c",
		pink: "#e11d48",
		red: "#dc2626",
		blossom: "#ec4899",
		honey: "#f59e0b",
		lime: "#65a30d",
		emerald: "#10b981",
		lagoon: "#0891b2",
		sky: "#0ea5e9",
		ocean: "#2563eb",
		indigo: "#6366f1",
		violet: "#7c3aed",
		orchid: "#d946ef",
		cocoa: "#92400e",
	}),
);
const fitsAddress = Schema.is(Id);
/** Tables whose rows have no id of their own. */
const LINKS = ["ticket_label", "project_board", "subscriber", "grant"];

/** Whoever Kaneo does not name. No id of Stellarc Auth's has a colon in it. */
const UNKNOWN = "kaneo:unknown";
const NO_MAKER = `Kaneo does not say who made it: created_by is ${UNKNOWN}`;
const ONE_LABEL = "one label here stands for all of its name";
const NO_NAME = "had no name: it is called Untitled";
const NO_TICKET = "its ticket did not come across";
const NO_BOARD = "its board did not come across";
const HIDDEN =
	"hidden from the organization in Kaneo: open it there and run again, or wait until Stellarc has permissions per board";
const STILL_OPEN =
	"HIDDEN IN KANEO SINCE AN EARLIER RUN, AND STILL OPEN TO THE WHOLE ORGANIZATION HERE. Nothing new of it came across";

/** Stellarc Auth's answer to its own import, as `apps/stellarc-auth/src/import.ts`
 * prints it. */
export function readMap(text: string, dryRun: boolean): IdMap {
	const answer = JSON.parse(text);
	if (!Array.isArray(answer?.map))
		throw new Error("The map is not the answer of Stellarc Auth's import");
	// A dry run there makes up an id for whoever is new, and forgets it.
	if (!dryRun && (answer.apply !== true || answer.errors?.length))
		throw new Error("The map is of an import that was not applied");
	const map: IdMap = { orgs: new Map(), users: new Map() };
	for (const { kind, ext, id } of answer.map) {
		const ids = { org: map.orgs, user: map.users }[kind as "org" | "user"];
		if (
			!ids ||
			!ext ||
			!id ||
			typeof ext !== "string" ||
			typeof id !== "string"
		)
			throw new Error("The map has an entry that is no org and no person");
		if (ids.has(ext) || [...ids.values()].includes(id))
			throw new Error(`The map names ${kind} ${ext} or ${id} twice`);
		ids.set(ext, id);
	}
	return map;
}

function lineOf(from: string, to: string, read: number): Line {
	const none = { created: 0, updated: 0, unchanged: 0, leftOut: 0 };
	return { from, to, read, ...none, why: {}, notes: {}, noHome: {} };
}
function note(line: Line, what: string, ref: string) {
	line.notes[what] ??= [];
	line.notes[what].push(ref);
}
function leave(line: Line, why: string, ref: string) {
	line.leftOut++;
	line.why[why] ??= [];
	line.why[why].push(ref);
}

/** Kaneo keeps UTC in columns without a zone. As text, for the microseconds. */
const stamped = (column: string) =>
	`to_char(x."${column}", 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "${column}"`;

async function read(
	from: Tx,
	catalog: Catalog,
	table: string,
	org: string,
): Promise<{ rows: Row[]; noHome: Record<string, number> }> {
	const known = catalog.get(table);
	// Kaneo's own release line left the migration of project_board out.
	if (!known) return { rows: [], noHome: {} };
	const columns = SOURCES[table].columns.split(" ");
	const rows = await from.unsafe(
		`SELECT ${columns
			.map((name) =>
				known.get(name)?.type === "timestamp without time zone"
					? stamped(name)
					: `x."${name}"`,
			)
			.join(", ")}
		FROM "${table}" x ${SOURCES[table].of} ORDER BY x.created_at, x.id`,
		[org],
	);
	const others = [...known].filter(([name]) => !columns.includes(name));
	const [counts] = await from.unsafe(
		`SELECT ${others
			.map(
				([name, { standard }]) =>
					`count(*) FILTER (WHERE x."${name}"::text <> ''
						AND x."${name}" IS DISTINCT FROM (${standard}))::int AS "${name}"`,
			)
			.join(", ")}
		FROM "${table}" x ${SOURCES[table].of}`,
		[org],
	);
	return {
		rows: [...rows],
		noHome: Object.fromEntries(
			Object.entries(counts ?? {}).filter(([, count]) => count > 0),
		),
	};
}

/** An order is only given to a new row. Whoever moves one ticket here numbers its
 * whole column again, which must not count as a change of all of them. */
const kept = (columns: string[]) =>
	columns.filter((name) => name !== "position");
/** The same row gives the same digest: the session is in UTC. */
const digest = (row: string, columns: string[]) =>
	`md5(ROW(${kept(columns)
		.map((name) => `${row}."${name}"`)
		.join(", ")})::text)`;
const WANT = (table: string) =>
	`WITH want AS (SELECT * FROM jsonb_populate_recordset(NULL::"${table}", $1::text::jsonb))`;
const ledger = (org: string) => `kaneo:${org}`;
function* chunks<T>(list: T[]) {
	for (let i = 0; i < list.length; i += 500) yield list.slice(i, i + 500);
}

/** What an import brought and is here: the Kaneo id and ours. Nobody changes
 * these rows until the import is through. */
async function present(to: Tx, org: string, table: string) {
	const rows = await to.unsafe(
		`SELECT import_source, ${LINKS.includes(table) ? "import_source AS id" : "id"}
		FROM "${table}" WHERE org_id = $1 AND import_source IS NOT NULL FOR UPDATE`,
		[org],
	);
	return new Map<string, string>(
		rows.map((row) => [row.import_source, row.id]),
	);
}

/** Two of one name get a number behind it, in the order they were made. A name is
 * also taken by a row that this run does not write: one made here, changed here,
 * or gone from Kaneo. */
async function fitNames(to: Tx, org: string, line: Line, rows: Row[]) {
	if (!rows.length) return;
	const key = (place: string, name: string) => `${place}\n${name}`;
	const owner = new Map<string, string | null>();
	const source = rows.map((row) => row.import_source);
	for (const row of await to.unsafe(
		`SELECT t.name, t.import_source, ${"board_id" in rows[0] ? "t.board_id" : "''"} AS place
		FROM "${line.to}" t LEFT JOIN identity_import r
			ON r.source_id = $2 AND r.table_name = $3 AND r.source_pk = t.import_source
		WHERE t.org_id = $1 AND (t.import_source IS NULL OR t.import_source <> ALL($4)
			OR r.digest IS DISTINCT FROM ${digest("t", Object.keys(rows[0]))})`,
		[org, ledger(org), line.to, source],
	))
		owner.set(key(row.place, row.name), row.import_source);
	for (const row of rows) {
		if (!row.name) {
			note(line, NO_NAME, row.import_source);
			row.name = "Untitled";
		}
		const place = row.board_id ?? "";
		const free = (name: string) =>
			!owner.has(key(place, name)) ||
			owner.get(key(place, name)) === row.import_source;
		let name = row.name;
		for (let n = 2; !free(name); n++) name = `${row.name} (${n})`;
		if (name !== row.name)
			note(line, "had a name that is taken: a number was added", name);
		row.name = name;
		owner.set(key(place, name), row.import_source);
	}
}

/** Brings `rows` into the table of `line`, and answers which Kaneo ids are there
 * now. A row that somebody changed or deleted here stays as it is. */
async function put(to: Tx, org: string, line: Line, rows: Row[]) {
	const table = line.to;
	const here = await present(to, org, table);
	if (!rows.length) return here;
	const columns = Object.keys(rows[0]);
	const list = columns.map((name) => `"${name}"`).join(", ");
	const ref = (row: Row) =>
		table === "ticket" ? `${row.key}-${row.number}` : row.import_source;

	const moved = new Set<Row>();
	if (columns.includes("id")) {
		const taken = await to.unsafe(
			`SELECT id FROM "${table}" WHERE id = ANY($1)`,
			[rows.map((row) => row.id)],
		);
		const ids = new Set(taken.map((row) => row.id));
		for (const row of rows) {
			const known = here.get(row.import_source);
			if (!known && (ids.has(row.id) || !fitsAddress(row.id))) moved.add(row);
			row.id = known ?? (moved.has(row) ? randomUUID() : row.id);
		}
	}

	const digests = async (rowsOf: string, values: string[]) =>
		new Map<string, string>(
			(await to.unsafe(`SELECT source, digest FROM (${rowsOf}) d`, values)).map(
				(row) => [row.source, row.digest],
			),
		);
	const now = await digests(
		`SELECT import_source AS source, ${digest("t", columns)} AS digest
		FROM "${table}" t WHERE org_id = $1 AND import_source IS NOT NULL`,
		[org],
	);
	const last = await digests(
		`SELECT source_pk AS source, digest FROM identity_import
		WHERE source_id = $1 AND table_name = $2`,
		[ledger(org), table],
	);
	const update: Row[] = [];
	const create: Row[] = [];
	for (const part of chunks(rows)) {
		const next = await digests(
			`${WANT(table)} SELECT import_source AS source, ${digest("w", columns)} AS digest FROM want w`,
			[JSON.stringify(part)],
		);
		for (const row of part) {
			const [is, was, wanted] = [now, last, next].map((all) =>
				all.get(row.import_source),
			);
			if (!is && !was) create.push(row);
			else if (!is) leave(line, "deleted here since the last import", ref(row));
			else if (is === wanted) line.unchanged++;
			else if (is === was) update.push(row);
			else if (wanted === was)
				leave(
					line,
					"changed here since the last import: kept as it is here",
					ref(row),
				);
			else
				leave(
					line,
					"changed here and in Kaneo: kept as it is here, without Kaneo's change",
					ref(row),
				);
		}
	}
	// First what is there, so that a name or number it gives up is free.
	const written: string[] = [];
	for (const part of chunks(update)) {
		await to.unsafe(
			`${WANT(table)} UPDATE "${table}" t
			SET ${kept(columns)
				.map((name) => `"${name}" = w."${name}"`)
				.join(", ")}
			FROM want w WHERE t.org_id = w.org_id AND t.import_source = w.import_source`,
			[JSON.stringify(part)],
		);
		line.updated += part.length;
		written.push(...part.map((row) => row.import_source));
	}
	for (const part of chunks(create)) {
		const made = await to.unsafe(
			`${WANT(table)} INSERT INTO "${table}" (${list}) SELECT ${list} FROM want
			ON CONFLICT DO NOTHING RETURNING import_source`,
			[JSON.stringify(part)],
		);
		const ids = new Set(made.map((row) => row.import_source));
		for (const row of part)
			if (!ids.has(row.import_source))
				leave(line, "another row here has its place already", ref(row));
			else if (moved.has(row))
				note(
					line,
					"its id is taken here, or cannot be in an address: it has a new one",
					ref(row),
				);
		line.created += ids.size;
		written.push(...ids);
	}
	for (const part of chunks(written))
		await to.unsafe(
			`INSERT INTO identity_import (source_id, table_name, source_pk, digest)
			SELECT $2, $3, t.import_source, ${digest("t", columns)} FROM "${table}" t
			WHERE t.org_id = $1 AND t.import_source = ANY($4)
			ON CONFLICT (source_id, table_name, source_pk) DO UPDATE SET digest = excluded.digest`,
			[org, ledger(org), table, part],
		);
	return present(to, org, table);
}

/** Kaneo's date pickers store the midnight that begins the day where the person
 * is, so 6 November in Jakarta is the 5th at 17:00 UTC. The nearest midnight in
 * UTC is the day they chose; a time that no zone's midnight falls on is a time. */
function dayOf(line: Line, ref: string, at: string | null) {
	if (!at) return null;
	const ms = Date.parse(`${at.slice(0, 23)}Z`);
	if (Number.isNaN(ms)) {
		note(line, "a date is in no year up to 9999: it is left out", ref);
		return null;
	}
	const exact = ms % (15 * 60_000) === 0;
	if (!exact) note(line, "a date had a time of day: only the day is kept", ref);
	return new Date(exact ? ms + 12 * 3_600_000 : ms).toISOString().slice(0, 10);
}

/** `#rrggbb`, nothing for no colour, and undefined for one that is not known. */
function colorOf(color: string | null) {
	if (!color) return null;
	if (COLOR.has(color)) return COLOR.get(color);
	const hex = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(color)?.[1];
	if (!hex) return undefined;
	return `#${hex.length === 3 ? hex.replace(/./g, "$&$&") : hex}`.toLowerCase();
}

/** All of one org, in the caller's transaction. */
async function importOrg(
	from: Tx,
	to: Tx,
	catalog: Catalog,
	ext: string,
	org: string,
	users: Map<string, string>,
) {
	const lines: Line[] = [];
	const strangers: Record<string, number> = {};
	/** Each `import_source` of this run, by the table it goes to. */
	const seen: Record<string, Set<string>> = {};
	const start = (source: string, target: string, rows: Row[], noHome = {}) => {
		const line = lineOf(source, target, rows.length);
		line.noHome = noHome;
		lines.push(line);
		return line;
	};
	/** Who somebody of Kaneo's is here. One who is not on the map keeps their
	 * Kaneo id, which nobody can take for one of ours. */
	const person = (id: string | null) => {
		if (!id) return UNKNOWN;
		const known = users.get(id);
		if (!known) strangers[id] = (strangers[id] ?? 0) + 1;
		return known ?? `kaneo:${id}`;
	};
	const text = (body: string | null) =>
		(body ?? "").replace(
			/(<kaneo-mention[^>]*\bid=")([^"]+)"/gi,
			(_, before, id) => `${before}${person(id)}"`,
		);
	const color = (line: Line, row: Row) => {
		const found = colorOf(row.color);
		if (found === undefined)
			note(line, "had a colour that is not known: it has none", row.id);
		return found ?? null;
	};

	const load = async (table: string, target: string) => {
		const { rows, noHome } = await read(from, catalog, table, ext);
		return { rows, line: start(table, target, rows, noHome) };
	};
	/** Answers which rows of this run are here. One that only an earlier run had is
	 * not among them, so that nothing new gets under it. */
	const bring = async (line: Line, rows: Row[]) => {
		seen[line.to] ??= new Set();
		for (const row of rows) seen[line.to].add(row.import_source);
		const here = await put(to, org, line, rows);
		return new Map([...here].filter(([source]) => seen[line.to].has(source)));
	};

	const [{ standard }] =
		await from`SELECT default_resource_privilege AS standard FROM organization WHERE id = ${ext}`;
	/** The ids of boards and projects that only people with a grant see in Kaneo,
	 * and of the tickets on such a board. */
	const hidden = new Set<string>();
	/** Those that everybody in the organization sees. Stellarc has no permissions
	 * per board yet, so it would show them the others too. */
	const open = (line: Line, rows: Row[]) =>
		rows.filter((row) => {
			// One without a value of its own follows the organization's.
			const may = row.org_privilege ?? standard;
			if (may === "none") {
				hidden.add(row.id);
				leave(line, HIDDEN, `${row.name} (${row.id})`);
				return false;
			}
			if (row.org_privilege || may !== "manage")
				note(
					line,
					`everybody in the organization had "${may}" in Kaneo, and has no such limit here`,
					row.id,
				);
			return true;
		});

	// A ticket names its maker only in its activity.
	const task = await read(from, catalog, "task", ext);
	const activity = await read(from, catalog, "activity", ext);

	const { rows: allBoards, line: boardLine } = await load("board", "board");
	// All tickets of a board have the key that it has now: Kaneo keeps no other.
	const keyOf = (row: Row): string => row.slug || "NONE";
	const boardRows = open(boardLine, allBoards).map((row, position) => {
		note(boardLine, NO_MAKER, row.id);
		if (!row.slug) note(boardLine, "had no key: it is NONE", row.id);
		return {
			id: row.id,
			org_id: org,
			name: row.name,
			description: text(row.description),
			position,
			import_source: row.id,
			created_by: UNKNOWN,
			created_at: row.created_at,
			updated_at: row.created_at,
			archived_at: row.archived_at,
			ticket_key: keyOf(row),
		};
	});
	await fitNames(to, org, boardLine, boardRows);
	const boards = await bring(boardLine, boardRows);
	for (const row of task.rows) if (hidden.has(row.board_id)) hidden.add(row.id);

	/** Those whose parent is here. */
	const under = (
		line: Line,
		rows: Row[],
		parents: Map<string, string>,
		column: string,
		why: string,
	) =>
		rows.filter((row) => {
			if (parents.has(row[column])) return true;
			leave(line, why, row.id);
			return false;
		});

	const { rows: allColumns, line: columnLine } = await load("column", "status");
	const columns = under(columnLine, allColumns, boards, "board_id", NO_BOARD);
	const statusOf = (ticket: Row) => {
		const own = allColumns.filter((row) => row.board_id === ticket.board_id);
		const named = own.filter((row) => row.slug === ticket.status);
		// Kaneo shows a ticket where its status says, and not where its column does.
		const found =
			named.find((row) => row.id === ticket.column_id) ??
			named[0] ??
			own.find((row) => row.id === ticket.column_id);
		return found?.id ?? `${ticket.board_id}:${ticket.status}`;
	};
	// Planned, Triage, Canceled and Duplicate are in no table of Kaneo's.
	const extra = new Map<string, Row>();
	for (const ticket of task.rows) {
		const id = statusOf(ticket);
		if (
			ticket.deleted_at ||
			extra.has(id) ||
			allColumns.some((row) => row.id === id)
		)
			continue;
		const words = ticket.status.replaceAll("-", " ");
		extra.set(id, {
			id,
			board_id: ticket.board_id,
			name: words.charAt(0).toUpperCase() + words.slice(1),
			color: null,
			// Behind the columns.
			position:
				1000 +
				["triage", "planned", "canceled", "duplicate"].indexOf(ticket.status),
			created_at: allBoards.find((row) => row.id === ticket.board_id)
				?.created_at,
		});
	}
	const extraLine = start("task.status", "status", [...extra.values()]);
	const extras = under(
		extraLine,
		[...extra.values()],
		boards,
		"board_id",
		NO_BOARD,
	);
	const statusRow = (line: Line) => (row: Row) => {
		if (row.position < 0) note(line, "its position was below 0", row.id);
		return {
			id: row.id,
			org_id: org,
			board_id: boards.get(row.board_id),
			name: row.name,
			color: color(line, row),
			position: Math.max(0, row.position),
			import_source: row.id,
			created_at: row.created_at,
		};
	};
	const columnRows = columns.map(statusRow(columnLine));
	const extraRows = extras.map((row) => ({
		...statusRow(extraLine)(row),
		id: randomUUID(),
	}));
	await fitNames(to, org, columnLine, [...columnRows, ...extraRows]);
	await bring(columnLine, columnRows);
	const statuses = await bring(extraLine, extraRows);

	const { rows: allMilestones, line: milestoneLine } = await load(
		"milestone",
		"milestone",
	);
	const milestoneRows = under(
		milestoneLine,
		allMilestones,
		boards,
		"board_id",
		NO_BOARD,
	).map((row) => {
		note(milestoneLine, NO_MAKER, row.id);
		return {
			id: row.id,
			org_id: org,
			board_id: boards.get(row.board_id),
			name: row.name,
			description: text(row.description),
			due_date: dayOf(milestoneLine, row.id, row.due_date),
			completed_at: row.completed_at,
			import_source: row.id,
			created_by: UNKNOWN,
			created_at: row.created_at,
			updated_at: row.updated_at,
		};
	});
	await fitNames(to, org, milestoneLine, milestoneRows);
	const milestones = await bring(milestoneLine, milestoneRows);

	/** Who made a ticket is only in its first activity. */
	const makers = new Map<string, string | null>();
	for (const row of activity.rows)
		if (row.type === "created" && !makers.has(row.task_id))
			makers.set(row.task_id, row.user_id);
	const taskLine = start("task", "ticket", task.rows, task.noHome);
	const ticketRows: Row[] = [];
	for (const row of task.rows) {
		const key = keyOf(allBoards.find((one) => one.id === row.board_id) as Row);
		const ref = `${key}-${row.number}`;
		if (row.deleted_at) {
			leave(taskLine, "is in Kaneo's trash", ref);
			continue;
		}
		if (!(row.number > 0)) {
			leave(taskLine, "has no number", row.id);
			continue;
		}
		if (!boards.has(row.board_id)) {
			leave(taskLine, NO_BOARD, ref);
			continue;
		}
		const own = statuses.get(statusOf(row));
		const status =
			own ??
			columns
				.filter((one) => one.board_id === row.board_id)
				.map((one) => statuses.get(one.id))
				.find(Boolean);
		if (!status) {
			leave(taskLine, "its board has no status here", ref);
			continue;
		}
		if (!own)
			note(taskLine, "its status is not here: it has the board's first", ref);
		const due = dayOf(taskLine, ref, row.due_date);
		const begin = dayOf(taskLine, ref, row.start_date);
		const wrongWay = begin && due && begin > due;
		if (wrongWay)
			note(
				taskLine,
				"started after it was due: the start date is left out",
				`${ref} (${begin})`,
			);
		if (!row.title) note(taskLine, NO_NAME, ref);
		if (row.priority && !PRIORITY.has(row.priority))
			note(taskLine, "had a priority that is not known: it has none", ref);
		if (row.position < 0) note(taskLine, "its position was below 0", ref);
		if (!makers.get(row.id)) note(taskLine, NO_MAKER, ref);
		if (row.milestone_id && !milestones.has(row.milestone_id))
			note(taskLine, "its milestone did not come across", ref);
		ticketRows.push({
			id: row.id,
			org_id: org,
			board_id: boards.get(row.board_id),
			status_id: status,
			key,
			number: row.number,
			title: row.title || "Untitled",
			description: text(row.description),
			priority: PRIORITY.get(row.priority) ?? "none",
			assignee_principal_id: row.assignee_id && person(row.assignee_id),
			milestone_id: milestones.get(row.milestone_id) ?? null,
			start_date: wrongWay ? null : begin,
			due_date: due,
			position: Math.max(0, row.position ?? 0),
			import_source: row.id,
			created_by: person(makers.get(row.id) ?? null),
			created_at: row.created_at,
			updated_at: row.updated_at,
			archived_at: row.archived_at,
		});
	}
	const tickets = await bring(taskLine, ticketRows);
	// Kaneo gives no number twice, also not that of a deleted ticket.
	for (const row of allBoards)
		if (boards.has(row.id) && row.last_task_number > 0)
			await to`INSERT INTO ticket_number AS n (org_id, key, last)
				VALUES (${org}, ${keyOf(row)}, ${row.last_task_number})
				ON CONFLICT (org_id, key) DO UPDATE SET last = excluded.last
				WHERE n.last < excluded.last`;

	const { rows: allRelations, line: relationLine } = await load(
		"task_relation",
		"ticket_relation",
	);
	const relationRows: Row[] = [];
	for (const row of allRelations) {
		const ticket = tickets.get(row.source_task_id);
		const related = tickets.get(row.target_task_id);
		if (!ticket || !related)
			leave(relationLine, "one of its tickets did not come across", row.id);
		else if (ticket === related)
			leave(relationLine, "is of a ticket with itself", row.id);
		else if (!RELATION.has(row.relation_type))
			leave(relationLine, `no relation here is "${row.relation_type}"`, row.id);
		else {
			note(relationLine, NO_MAKER, row.id);
			relationRows.push({
				id: row.id,
				org_id: org,
				ticket_id: ticket,
				related_ticket_id: related,
				relation: RELATION.get(row.relation_type),
				import_source: row.id,
				created_by: UNKNOWN,
				created_at: row.created_at,
			});
		}
	}
	await bring(relationLine, relationRows);

	// Kaneo has a row for every ticket with a label; here a label is one row. What
	// makes two of them the same is the name, so that is its `import_source`.
	const { rows: allLabels, line: labelLine } = await load("label", "label");
	const byName = new Map<string, Row>();
	for (const row of allLabels) {
		// A name that is only on tickets that nobody sees here is not shown either.
		if (row.task_id && !tickets.has(row.task_id)) {
			leave(labelLine, NO_TICKET, row.id);
			continue;
		}
		if (!row.name) note(labelLine, NO_NAME, row.id);
		row.name ||= "Untitled";
		const one = byName.get(row.name);
		// The organization's own one has the colour that is offered.
		const better = !one || (one.task_id && !row.task_id);
		if (better) byName.set(row.name, row);
		if (one) leave(labelLine, ONE_LABEL, better ? one.id : row.id);
	}
	const labels = await bring(
		labelLine,
		[...byName].map(([name, row]) => {
			note(labelLine, NO_MAKER, name);
			return {
				id: row.id,
				org_id: org,
				name,
				color: color(labelLine, row),
				import_source: name,
				created_by: UNKNOWN,
				created_at: row.created_at,
			};
		}),
	);
	// One that was made or renamed here has the name before Kaneo's.
	for (const row of await to`SELECT id, name FROM label WHERE org_id = ${org}`)
		if (!labels.has(row.name)) labels.set(row.name, row.id);

	const linked = allLabels.filter((row) => row.task_id);
	const linkLine = start("label (on a ticket)", "ticket_label", linked);
	await bring(
		linkLine,
		under(
			linkLine,
			under(linkLine, linked, tickets, "task_id", NO_TICKET),
			labels,
			"name",
			"its label did not come across",
		).map((row) => ({
			org_id: org,
			ticket_id: tickets.get(row.task_id),
			label_id: labels.get(row.name),
			import_source: row.id,
			created_at: row.created_at,
		})),
	);

	const { rows: allProjects, line: projectLine } = await load(
		"project",
		"project",
	);
	const projectRows = open(projectLine, allProjects).map((row, position) => ({
		id: row.id,
		org_id: org,
		name: row.name,
		description: text(
			[row.summary, row.description].filter(Boolean).join("\n\n"),
		),
		position,
		import_source: row.id,
		created_by: person(row.created_by),
		created_at: row.created_at,
		updated_at: row.updated_at,
		archived_at: row.archived_at,
	}));
	await fitNames(to, org, projectLine, projectRows);
	const projects = await bring(projectLine, projectRows);

	const { rows: shares, line: shareLine } = await load(
		"project_board",
		"project_board",
	);
	await bring(
		shareLine,
		under(
			shareLine,
			under(shareLine, shares, boards, "board_id", NO_BOARD),
			projects,
			"project_id",
			"its project did not come across",
		).map((row) => ({
			org_id: org,
			project_id: projects.get(row.project_id),
			board_id: boards.get(row.board_id),
			position: row.rank,
			import_source: row.id,
			created_at: row.created_at,
		})),
	);

	const said = activity.rows.filter((row) => row.type === "comment");
	const commentLine = start("activity (comments)", "comment", said);
	const commentRows: Row[] = [];
	for (const row of under(commentLine, said, tickets, "task_id", NO_TICKET)) {
		if (!row.content) {
			leave(commentLine, "has no text", row.id);
			continue;
		}
		if (row.external_url)
			note(
				commentLine,
				"came from outside: the link to it is left out",
				row.id,
			);
		if (!row.user_id && !row.external_user_name)
			note(commentLine, NO_MAKER, row.id);
		commentRows.push({
			id: row.id,
			org_id: org,
			ticket_id: tickets.get(row.task_id),
			body: text(row.content),
			import_source: row.id,
			created_by:
				!row.user_id && row.external_user_name
					? `${row.external_source ?? "outside"}:${row.external_user_name}`
					: person(row.user_id),
			created_at: row.created_at,
			updated_at: row.updated_at,
		});
	}
	await bring(commentLine, commentRows);

	const done = activity.rows.filter((row) => row.type !== "comment");
	const activityLine = start("activity", "activity", done, activity.noHome);
	const activityRows: Row[] = [];
	for (const row of under(activityLine, done, tickets, "task_id", NO_TICKET)) {
		if (!row.type) {
			leave(activityLine, "does not say what happened", row.id);
			continue;
		}
		const data = row.event_data ?? {};
		const payload =
			Array.isArray(data) || typeof data !== "object" ? { data } : { ...data };
		// A ticket that moved names both boards, and the status it had on each.
		const secret = [
			["fromBoardId", "fromBoardName", "oldStatus"],
			["toBoardId", "toBoardName", "newStatus"],
		]
			.filter(([id]) => hidden.has(payload[id]))
			.flat();
		for (const [name, value] of Object.entries(payload))
			if (hidden.has(value as string)) secret.push(name);
		for (const name of secret) delete payload[name];
		if (secret.length)
			note(activityLine, "named a hidden board: that is left out", row.id);
		for (const name of ["newAssigneeId", "targetUserId", "resolvedBy"])
			if (typeof payload[name] === "string")
				payload[name] = person(payload[name]);
		for (const name of ["fromBoardId", "toBoardId"])
			if (boards.has(payload[name])) payload[name] = boards.get(payload[name]);
		for (const name of [
			"external_user_name",
			"external_source",
			"external_url",
		])
			if (row[name]) payload[name] = row[name];
		if (row.content) payload.content = text(row.content);
		if (row.updated_at !== row.created_at) payload.updated_at = row.updated_at;
		activityRows.push({
			id: row.id,
			org_id: org,
			ticket_id: tickets.get(row.task_id),
			type: row.type,
			payload,
			import_source: row.id,
			actor_principal_id: row.user_id && person(row.user_id),
			created_at: row.created_at,
		});
	}
	await bring(activityLine, activityRows);

	/** A follower or a grant is nothing but the person: without one it waits for a
	 * run whose map has them. */
	const onMap = (line: Line, rows: Row[]) =>
		rows.filter((row) => {
			if (users.has(row.user_id)) return true;
			person(row.user_id);
			leave(line, "is of a person who is not on the map", row.id);
			return false;
		});
	const { rows: followers, line: followerLine } = await load(
		"task_follower",
		"subscriber",
	);
	await bring(
		followerLine,
		onMap(
			followerLine,
			under(followerLine, followers, tickets, "task_id", NO_TICKET),
		).map((row) => ({
			org_id: org,
			ticket_id: tickets.get(row.task_id),
			principal_id: users.get(row.user_id),
			import_source: row.id,
			created_at: row.created_at,
		})),
	);

	const { rows: allGrants, line: grantLine } = await load(
		"resource_grant",
		"grant",
	);
	const resources: Record<string, Map<string, string>> = {
		board: boards,
		project: projects,
	};
	const grants = allGrants.filter((row) => {
		const why = !resources[row.resource_type]
			? `is on a ${row.resource_type}: no table for it here yet`
			: !resources[row.resource_type].has(row.resource_id)
				? `its ${row.resource_type} did not come across`
				: row.team_id
					? "is a team's: grants here are a person's"
					: undefined;
		if (why) leave(grantLine, why, row.id);
		return !why;
	});
	await bring(
		grantLine,
		onMap(grantLine, grants).map((row) => ({
			org_id: org,
			principal_id: users.get(row.user_id),
			resource_type: row.resource_type,
			resource_id: resources[row.resource_type].get(row.resource_id),
			capability: row.privilege,
			import_source: row.id,
			created_at: row.created_at,
		})),
	);

	for (const [table, ids] of Object.entries(seen)) {
		const line = lines.find((one) => one.to === table) as Line;
		for (const id of (await present(to, org, table)).keys())
			if (!ids.has(id))
				note(
					line,
					hidden.has(id)
						? STILL_OPEN
						: "came with an earlier run and not with this one: it stays here",
					id,
				);
	}
	return { lines, strangers };
}

/** Takes the transaction back, and has the answer. */
class Undone extends Error {
	constructor(readonly answer: Awaited<ReturnType<typeof importOrg>>) {
		super("undone");
	}
}

/** Imports every org of `source` that is on the map, each in a transaction of its
 * own, or only `org` (its id or slug in Kaneo). */
export async function importKaneo(input: {
	source: Sql;
	target: Sql;
	map: IdMap;
	org?: string;
	dryRun?: boolean;
}): Promise<Report> {
	const { source, target, map, dryRun = false } = input;
	const report: Report = { dryRun, orgs: [], missing: [], tables: [] };
	// Everything of Kaneo's is read here: one moment of it, and nothing written.
	await source
		.begin("isolation level repeatable read read only", async (from) => {
			const catalog: Catalog = new Map();
			for (const row of await from`
				SELECT c.table_name, c.column_name, c.data_type, c.column_default
				FROM information_schema.columns c JOIN information_schema.tables t
					USING (table_schema, table_name)
				WHERE table_schema = current_schema() AND t.table_type = 'BASE TABLE'
				ORDER BY c.table_name, c.ordinal_position`) {
				const columns = catalog.get(row.table_name) ?? new Map();
				catalog.set(row.table_name, columns);
				columns.set(row.column_name, {
					type: row.data_type,
					standard: row.column_default ?? "NULL",
				});
			}
			const found = await from`SELECT o.id, o.slug,
				(SELECT count(*)::int FROM board WHERE organization_id = o.id) AS boards,
				(SELECT count(*)::int FROM task JOIN board ON board.id = task.board_id
					WHERE organization_id = o.id) AS tickets
				FROM organization o ORDER BY o.id`;
			const orgs = found.filter(
				({ id, slug }) => !input.org || id === input.org || slug === input.org,
			);
			if (input.org && !orgs.length)
				throw new Error(`Kaneo has no organization ${input.org}`);

			for (const table of catalog.keys()) {
				if (SOURCES[table]) continue;
				const [{ rows }] = await from.unsafe(
					`SELECT count(*)::int AS rows FROM "${table}"`,
				);
				const reason =
					NOT_IMPORTED.get(table) ?? "this import does not know the table";
				report.tables.push({ table, rows, reason });
			}
			for (const { id: ext, slug, boards, tickets } of orgs) {
				const id = map.orgs.get(ext);
				if (!id) {
					report.missing.push({ ext, slug, boards, tickets });
					continue;
				}
				const answer = await target
					.begin(async (to) => {
						// What every write of the tracker's API takes first.
						await to`INSERT INTO org_event_counter (org) VALUES (${id}) ON CONFLICT DO NOTHING`;
						await to`SELECT 1 FROM org_event_counter WHERE org = ${id} FOR UPDATE`;
						await to`SET LOCAL TimeZone = 'UTC'`;
						// PostgreSQL keeps its plan for checking a reference. The one from a
						// small org reads all tickets for every activity of a large one.
						await to`DISCARD PLANS`;
						const done = await importOrg(from, to, catalog, ext, id, map.users);
						if (dryRun) throw new Undone(done);
						return done;
					})
					.catch((error) => {
						if (error instanceof Undone) return error.answer;
						// PostgreSQL's detail of a broken CHECK is the whole row.
						const detail = error?.code === "23505" ? ` ${error.detail}` : "";
						const words = `${error?.message ?? error}${detail}`;
						return { lines: [], strangers: {}, error: words };
					});
				report.orgs.push({ ext, id, ...answer });
			}
		})
		.catch((error) => {
			// An org that could not be read has said so, and others may be in.
			if (!report.orgs.some((org) => org.error)) throw error;
		});
	return report;
}

/** The report as text, with every row that was left out or changed. */
export function printed(report: Report) {
	const out: string[] = [];
	const list = (what: string, refs: string[]) => {
		// These two are how it always is, and lose nothing.
		const which = what === NO_MAKER || what.endsWith(ONE_LABEL);
		out.push(
			`    ${refs.length} ${what}${which ? "" : `: ${refs.join(", ")}`}`,
		);
	};
	const row = (cells: (string | number)[]) =>
		out.push(
			cells
				.map((cell, i) =>
					i ? String(cell).padStart(10) : `  ${cell}`.padEnd(42),
				)
				.join(""),
		);
	if (report.dryRun) out.push("DRY RUN: nothing was written.", "");
	for (const { ext, id, lines, strangers, error } of report.orgs) {
		out.push(`Organization ${ext}, here ${id}`);
		if (error) {
			out.push(`  FAILED, and nothing of it came across: ${error}`, "");
			continue;
		}
		row(["", "read", "created", "updated", "unchanged", "left out"]);
		for (const line of lines) {
			const { read, created, updated, unchanged, leftOut } = line;
			row([
				`${line.from} -> ${line.to}`,
				...[read, created, updated, unchanged, leftOut],
			]);
			for (const [why, refs] of Object.entries(line.why))
				list(`left out, ${why}`, refs);
			for (const [what, refs] of Object.entries(line.notes)) list(what, refs);
			for (const [name, count] of Object.entries(line.noHome))
				out.push(
					`    ${count} had something in ${name}, which has no place here`,
				);
		}
		const unknown = Object.entries(strangers);
		if (unknown.length)
			out.push(
				"  Not on the map, and named here as kaneo:<their Kaneo id>:",
				...unknown.map(([who, times]) => `    ${who} (${times} times)`),
			);
		out.push("");
	}
	for (const { ext, slug, boards, tickets } of report.missing)
		out.push(
			`Organization ${ext} (${slug}) is not on the map: its ${boards} boards and ${tickets} tickets were NOT imported.`,
			"",
		);
	out.push("Not imported, counted over all organizations:");
	for (const { table, rows, reason } of report.tables)
		out.push(
			`  ${`${table}`.padEnd(34)}${String(rows).padStart(8)}  ${reason}`,
		);
	return out.join("\n");
}
