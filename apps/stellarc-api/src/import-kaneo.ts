import { randomUUID } from "node:crypto";
import { Schema } from "effect";
import type { Row, Sql, TransactionSql } from "postgres";
import { filePath, Id } from "../../../packages/contracts/src/tracker";
import { STELLARC_DOMAIN_TABLES } from "../../../packages/domain/src/stellarc";
import { bytesOf, relinked, type Source, sizeOf } from "./import-kaneo-files";

/**
 * The one-time import of a Kaneo database (ADR 0014, section 2): boards, tickets
 * and what hangs on them. Orgs and people are Stellarc Auth's and are imported
 * there first; its answer says who is who here.
 *
 * A run is all or nothing: one transaction for all its orgs. It replaces what an
 * earlier one brought, until somebody works in one of them. `import_source` holds
 * the Kaneo row's id, and one row of `identity_import` which Kaneo org an org
 * came from.
 *
 * ponytail: an org's rows are held in memory, its files one after the other, and
 * one import runs at a time.
 */

type Tx = TransactionSql;
type Catalog = Map<string, Map<string, { type: string; standard: string }>>;

/** From one Kaneo table into one of ours. `read` is the sum of the other two. */
export type Line = {
	from: string;
	to: string;
	read: number;
	created: number;
	leftOut: number;
	/** Why rows were left out, and which. */
	why: Record<string, string[]>;
	/** What is not as it was in Kaneo in rows that did come across, and which
	 * statuses are finished. */
	notes: Record<string, string[]>;
	/** Columns without a place here, and how many rows had something in them. */
	noHome: Record<string, number>;
};
export type Report = {
	dryRun: boolean;
	orgs: {
		ext: string;
		name: string;
		slug: string;
		id: string;
		lines: Line[];
		/** People who are not on the map, and how often they are named. */
		strangers: Record<string, number>;
		/** Why nothing of this run came across. */
		error?: string;
	}[];
	/** Orgs that are not on the map. */
	missing: {
		ext: string;
		name: string;
		slug: string;
		boards: number;
		tickets: number;
	}[];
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
		columns: "id board_id name slug position color is_final created_at",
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
	asset: {
		// Of its ticket's org: a ticket that moved may have left the other behind.
		of: `LEFT JOIN task t ON t.id = x.task_id LEFT JOIN board b ON b.id = t.board_id
			WHERE coalesce(b.organization_id, x.organization_id) = $1`,
		// What kind of file it is, its bytes say here.
		columns:
			"id organization_id board_id repo_id task_id object_key filename mime_type kind size created_by created_at",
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
			"time_entry task_template workflow_rule data_table data_table_field data_table_row data_table_cell external_link",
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
/** What only links two things. Kaneo may have a link twice, and here it is once. */
const LINKS =
	"ticket_relation ticket_label project_board subscriber grant".split(" ");
/** The statuses that Kaneo has without a column, in its order. */
const NO_COLUMN = ["triage", "planned", "canceled", "duplicate"];
/** Those that close a ticket in Kaneo where no column says whether they do. */
const CLOSED = ["done", "canceled", "duplicate"];
const FINISHED = "finished, as in Kaneo";

/** Whoever Kaneo does not name: it never does for a board, a milestone, a label or
 * a relation. No id of Stellarc Auth's has a colon in it. */
const UNKNOWN = "kaneo:unknown";
const NO_MAKER = `Kaneo does not say who made it: created_by is ${UNKNOWN}`;
const ONE_LABEL = "one label here stands for all of its name";
const NO_NAME = "had no name: it is called Untitled";
const NO_TICKET = "its ticket did not come across";
const NO_BOARD = "its board did not come across";
const EARLY = "a date may be a day early, if it was picked in UTC+13 or +14";
const HIDDEN =
	"hidden from the organization in Kaneo: open it there and run again, or wait until Stellarc has permissions per board";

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

function note(line: Line, what: string, ref: string) {
	line.notes[what] ??= [];
	line.notes[what].push(ref);
}
function leave(line: Line, why: string, ref: string) {
	line.leftOut++;
	line.why[why] ??= [];
	line.why[why].push(ref);
}

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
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
	// Only project_board may be missing: `importKaneo` has looked.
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
					`count(*) FILTER (WHERE x.${quoted(name)}::text <> ''
						AND x.${quoted(name)} IS DISTINCT FROM (${standard}))::int AS ${quoted(name)}`,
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

/** Two of one name get a number behind it, in the order they were made. */
function fitNames(line: Line, rows: Row[]) {
	const taken = new Set<string>();
	for (const row of rows) {
		if (!row.name) {
			note(line, NO_NAME, row.import_source);
			row.name = "Untitled";
		}
		const place = (name: string) => `${row.board_id ?? ""}\n${name}`;
		let name = row.name;
		for (let n = 2; taken.has(place(name)); n++) name = `${row.name} (${n})`;
		if (name !== row.name)
			note(
				line,
				"had a name that is taken: a number was added",
				`${name} (${row.import_source})`,
			);
		row.name = name;
		taken.add(place(name));
	}
}

/** Behind every position that Kaneo can hold. */
const LAST = 2 ** 31;
/** Counts siblings from 0, in their order. In Kaneo a position may be below 0, or
 * so high that the API could put nothing behind it. */
function countUp(rows: Row[], parent: string) {
	const next = new Map<string, number>();
	for (const row of [...rows].sort(
		(a, b) => (a.position ?? LAST) - (b.position ?? LAST),
	)) {
		row.position = next.get(row[parent]) ?? 0;
		next.set(row[parent], row.position + 1);
	}
}

/** Brings `rows` into the table of `line`, and answers which id each Kaneo id
 * that came across has here. */
async function bring(to: Tx, line: Line, rows: Row[]) {
	const here = new Map<string, string>();
	if (!rows.length) return here;
	const table = quoted(line.to);
	const ref = (row: Row) =>
		row.number ? `${row.key}-${row.number}` : row.import_source;
	if (rows[0].id) {
		const found = await to.unsafe(
			`SELECT id FROM ${table} WHERE id = ANY($1)`,
			[rows.map((row) => row.id)],
		);
		const taken = new Set(found.map((row) => row.id));
		for (const row of rows) {
			if (!taken.has(row.id) && fitsAddress(row.id)) continue;
			note(
				line,
				"its id is taken here, or cannot be in an address: it has a new one",
				ref(row),
			);
			row.id = randomUUID();
		}
	}
	const columns = Object.keys(rows[0]).map(quoted).join(", ");
	for (let i = 0; i < rows.length; i += 500) {
		const part = rows.slice(i, i + 500);
		const made = await to.unsafe(
			`INSERT INTO ${table} (${columns}) SELECT ${columns}
			FROM jsonb_populate_recordset(NULL::${table}, $1::text::jsonb)
			${LINKS.includes(line.to) ? "ON CONFLICT DO NOTHING" : ""} RETURNING import_source`,
			[JSON.stringify(part)],
		);
		const sources = new Set(made.map((row) => row.import_source));
		for (const row of part)
			if (sources.has(row.import_source)) here.set(row.import_source, row.id);
			else leave(line, "another row here has its place already", ref(row));
	}
	line.created += here.size;
	return here;
}

const REPLACED = [...STELLARC_DOMAIN_TABLES, "ticket_number"];

/** Why the org may not be replaced, if so. Holds it from then on, by the lock that
 * every write of the tracker's API takes first: each of those has an event, which
 * nobody may delete, and an import has none. */
async function refusal(to: Tx, ext: string, org: string) {
	const why: string[] = [];
	await to`INSERT INTO org_event_counter (org) VALUES (${org}) ON CONFLICT DO NOTHING`;
	await to`SELECT 1 FROM org_event_counter WHERE org = ${org} FOR UPDATE`;
	const [event] = await to`SELECT created_at::date::text AS day FROM event
		WHERE org = ${org} AND starts_with(plugin_type, 'tracker:')
		ORDER BY seq LIMIT 1`;
	if (event) why.push(`people work in it since ${event.day}`);
	// `digest` holds our org.
	const bound = await to`SELECT source_pk, digest FROM identity_import
		WHERE source_id = 'kaneo' AND table_name = 'organization'
			AND (source_pk = ${ext} OR digest = ${org})`;
	for (const { source_pk: from, digest } of bound)
		if (from !== ext || digest !== org)
			why.push(
				`an earlier run brought Kaneo's ${from} into ${digest}: the map is not the one of that run`,
			);
	const brought = bound.some(({ digest }) => digest === org);
	for (const table of REPLACED) {
		if (brought && table === "ticket_number") continue;
		const [own] = await to`SELECT 1 FROM ${to(table)} WHERE org_id = ${org}
			${brought ? to`AND import_source IS NULL` : to``} LIMIT 1`;
		if (own) why.push(`it has a ${table} that no import brought`);
	}
	return why.length ? why.join("; ") : undefined;
}

/** Takes out what an earlier run brought into the org. */
async function clear(to: Tx, ext: string, org: string) {
	await to`INSERT INTO identity_import
		VALUES ('kaneo', 'organization', ${ext}, ${org}) ON CONFLICT DO NOTHING`;
	// A ticket holds its milestone and its status.
	for (const table of ["ticket", ...REPLACED])
		await to`DELETE FROM ${to(table)} WHERE org_id = ${org}`;
}

/** Kaneo's date pickers store the midnight that begins the day where the person
 * is, so 6 November in Jakarta is the 5th at 17:00 UTC. The nearest midnight in
 * UTC is the day they chose, but for zones more than 12 hours ahead, which look
 * like Hawaii and Samoa. A time that no zone's midnight falls on is a time. */
function dayOf(line: Line, ref: string, at: string | null) {
	if (!at) return null;
	const ms = Date.parse(`${at.slice(0, 23)}Z`);
	if (Number.isNaN(ms)) {
		note(line, "a date is in no year up to 9999: it is left out", ref);
		return null;
	}
	const exact = ms % (15 * 60_000) === 0;
	if (!exact) note(line, "a date had a time of day: only the day is kept", ref);
	else if ([10, 11].includes(new Date(ms).getUTCHours()))
		note(line, EARLY, ref);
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
	files?: Source,
) {
	const lines: Line[] = [];
	const strangers: Record<string, number> = {};
	const start = (source: string, target: string, rows: Row[], noHome = {}) => {
		const line: Line = {
			from: source,
			to: target,
			read: rows.length,
			created: 0,
			leftOut: 0,
			why: {},
			notes: {},
			noHome,
		};
		lines.push(line);
		return line;
	};
	/** What every row here has from its row there. */
	const same = (row: Row) => ({
		org_id: org,
		import_source: row.id,
		created_at: row.created_at,
	});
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
	const [{ standard }] =
		await from`SELECT default_resource_privilege AS standard FROM organization WHERE id = ${ext}`;
	/** Those that everybody in the organization sees. Stellarc has no permissions
	 * per board yet, so it would show them the others too. */
	const open = (line: Line, rows: Row[]) =>
		rows.filter((row) => {
			// One without a value of its own follows the organization's.
			const may = row.org_privilege ?? standard;
			if (may === "none") {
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
	// All tickets of a board have the key that it has now: Kaneo keeps no other,
	// and shows and compares it in capitals.
	const keyOf = (row: Row): string => (row.slug || "NONE").toUpperCase();
	const boardRows = open(boardLine, allBoards).map((row, position) => {
		if (!row.slug) note(boardLine, "had no key: it is NONE", row.id);
		return {
			id: row.id,
			...same(row),
			name: row.name,
			description: text(row.description),
			position,
			created_by: UNKNOWN,
			updated_at: row.created_at,
			archived_at: row.archived_at,
			ticket_key: keyOf(row),
		};
	});
	fitNames(boardLine, boardRows);
	const boards = await bring(to, boardLine, boardRows);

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
	/** Kaneo shows a ticket where its status says, and not where its column does. */
	const statusOf = (ticket: Row): { id: string; odd?: string } => {
		const own = allColumns.filter((row) => row.board_id === ticket.board_id);
		const at = own.find((row) => row.id === ticket.column_id);
		if (at && at.slug === ticket.status) return { id: at.id };
		const named = own.find((row) => row.slug === ticket.status);
		if (at && !named && !NO_COLUMN.includes(ticket.status))
			return { id: at.id, odd: "its status is not known: it is in its column" };
		return {
			id: named?.id ?? `${ticket.board_id}:${ticket.status}`,
			odd:
				at &&
				"its column is not that of its status: it is where Kaneo shows it",
		};
	};
	// Planned, Triage, Canceled and Duplicate are in no table of Kaneo's.
	const extra = new Map<string, Row>();
	for (const ticket of task.rows) {
		const { id } = statusOf(ticket);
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
			position: LAST + NO_COLUMN.indexOf(ticket.status),
			is_final: CLOSED.includes(ticket.status),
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
	const statusRow = (line: Line) => (row: Row) => ({
		id: row.id,
		...same(row),
		board_id: boards.get(row.board_id),
		name: row.name,
		color: color(line, row),
		position: row.position,
		finished: row.is_final,
	});
	const columnRows = columns.map(statusRow(columnLine));
	const extraRows = extras.map((row) => ({
		...statusRow(extraLine)(row),
		id: randomUUID(),
	}));
	fitNames(columnLine, [...columnRows, ...extraRows]);
	countUp([...columnRows, ...extraRows], "board_id");
	for (const [line, rows] of [
		[columnLine, columnRows],
		[extraLine, extraRows],
	] as const)
		for (const row of rows.filter((one) => one.finished)) {
			const board = boardRows.find((one) => one.id === row.board_id);
			note(line, FINISHED, `${board?.ticket_key} ${row.name}`);
		}
	const statuses = new Map([
		...(await bring(to, columnLine, columnRows)),
		...(await bring(to, extraLine, extraRows)),
	]);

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
	).map((row) => ({
		id: row.id,
		...same(row),
		board_id: boards.get(row.board_id),
		name: row.name,
		description: text(row.description),
		due_date: dayOf(milestoneLine, row.id, row.due_date),
		completed_at: row.completed_at,
		created_by: UNKNOWN,
		updated_at: row.updated_at,
	}));
	fitNames(milestoneLine, milestoneRows);
	const milestones = await bring(to, milestoneLine, milestoneRows);

	/** Who made a ticket is only in its first activity. */
	const makers = new Map<string, string | null>();
	for (const row of activity.rows)
		if (/^created?$/.test(row.type) && !makers.has(row.task_id))
			makers.set(row.task_id, row.user_id);
	const taskLine = start("task", "ticket", task.rows, task.noHome);
	const ticketRows: Row[] = [];
	const highest = new Map<string, number>();
	// One that was moved in Kaneo since an earlier run may still be in the old org
	// here, if this run does not import that one too.
	const elsewhere = new Map<string, string>(
		(
			await to`SELECT import_source, org_id FROM ticket WHERE org_id <> ${org}
				AND import_source = ANY(${task.rows.map((row) => row.id)})`
		).map((row) => [row.import_source, row.org_id]),
	);
	// Two boards may have one key here. Then they share its numbers, and no ticket
	// may have that of another.
	const holders = new Map<string, Row>();
	const twice = new Map<string, number[]>();
	for (const row of task.rows) {
		highest.set(
			row.board_id,
			Math.max(highest.get(row.board_id) ?? 0, row.number ?? 0),
		);
		const board = allBoards.find((one) => one.id === row.board_id) as Row;
		const key = keyOf(board);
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
		const old = elsewhere.get(row.id);
		if (old) {
			leave(
				taskLine,
				`was moved here in Kaneo, and is still in ${old} here, which this run does not import: run without --org and with that org on the map, or, if people work there, move it by hand`,
				ref,
			);
			continue;
		}
		const holder = holders.get(ref);
		if (holder) {
			const pair = [holder, board]
				.map(({ id, name, slug }) => `${name} (${id}, key "${slug}")`)
				.join(" and ");
			twice.set(pair, [...(twice.get(pair) ?? []), row.number]);
		}
		holders.set(ref, holder ?? board);
		const status = statusOf(row);
		if (status.odd) note(taskLine, status.odd, `${ref} (${row.status})`);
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
		if (!makers.get(row.id)) note(taskLine, NO_MAKER, ref);
		if (row.milestone_id && !milestones.has(row.milestone_id))
			note(taskLine, "its milestone did not come across", ref);
		ticketRows.push({
			id: row.id,
			...same(row),
			board_id: boards.get(row.board_id),
			status_id: statuses.get(status.id),
			key,
			number: row.number,
			title: row.title || "Untitled",
			description: text(row.description),
			priority: PRIORITY.get(row.priority) ?? "none",
			assignee_principal_id: row.assignee_id && person(row.assignee_id),
			milestone_id: milestones.get(row.milestone_id) ?? null,
			start_date: wrongWay ? null : begin,
			due_date: due,
			position: row.position,
			created_by: person(makers.get(row.id) ?? null),
			updated_at: row.updated_at,
			archived_at: row.archived_at,
		});
	}
	if (twice.size)
		throw new Error(
			[...twice]
				.map(
					([pair, numbers]) =>
						`the boards ${pair} have one key here, and both have a ticket ${numbers.join(", ")}: give one another key in Kaneo`,
				)
				.join("; "),
		);
	countUp(ticketRows, "status_id");
	const tickets = await bring(to, taskLine, ticketRows);
	// Kaneo gives no number twice, also not that of a deleted ticket. Its counter
	// may be behind the numbers there are (its `claim-task-numbers.ts`).
	for (const row of allBoards) {
		const last = Math.max(row.last_task_number, highest.get(row.id) ?? 0);
		if (boards.has(row.id) && last > 0)
			await to`INSERT INTO ticket_number AS n (org_id, key, last)
				VALUES (${org}, ${keyOf(row)}, ${last}) ON CONFLICT (org_id, key)
				DO UPDATE SET last = greatest(n.last, excluded.last)`;
	}
	/** Ids that must not be named: of boards and tickets that did not come across. */
	const lost = new Set(
		[...allBoards, ...task.rows]
			.map((row) => row.id)
			.filter((id) => !boards.has(id) && !tickets.has(id)),
	);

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
			relationRows.push({
				id: row.id,
				...same(row),
				ticket_id: ticket,
				related_ticket_id: related,
				relation: RELATION.get(row.relation_type),
				created_by: UNKNOWN,
			});
		}
	}
	await bring(to, relationLine, relationRows);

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
	for (const row of allLabels) {
		const one = byName.get(row.name);
		if (
			one &&
			(!row.task_id || tickets.has(row.task_id)) &&
			colorOf(row.color) !== colorOf(one.color)
		)
			note(
				labelLine,
				"had another colour than the label that stands for its name",
				`${row.name} (${row.id}, ${row.color})`,
			);
	}
	const labels = await bring(
		to,
		labelLine,
		[...byName].map(([name, row]) => ({
			id: row.id,
			...same(row),
			name,
			color: color(labelLine, row),
			import_source: name,
			created_by: UNKNOWN,
		})),
	);
	const linked = allLabels.filter((row) => row.task_id);
	const linkLine = start("label (on a ticket)", "ticket_label", linked);
	await bring(
		to,
		linkLine,
		under(linkLine, linked, tickets, "task_id", NO_TICKET).map((row) => ({
			...same(row),
			ticket_id: tickets.get(row.task_id),
			label_id: labels.get(row.name),
		})),
	);

	const { rows: allProjects, line: projectLine } = await load(
		"project",
		"project",
	);
	const projectRows = open(projectLine, allProjects).map((row, position) => ({
		id: row.id,
		...same(row),
		name: row.name,
		description: text(
			[row.summary, row.description].filter(Boolean).join("\n\n"),
		),
		position,
		created_by: person(row.created_by),
		updated_at: row.updated_at,
		archived_at: row.archived_at,
	}));
	fitNames(projectLine, projectRows);
	const projects = await bring(to, projectLine, projectRows);

	const { rows: shares, line: shareLine } = await load(
		"project_board",
		"project_board",
	);
	await bring(
		to,
		shareLine,
		under(
			shareLine,
			under(shareLine, shares, boards, "board_id", NO_BOARD),
			projects,
			"project_id",
			"its project did not come across",
		).map((row) => ({
			...same(row),
			project_id: projects.get(row.project_id),
			board_id: boards.get(row.board_id),
			position: row.rank,
		})),
	);

	const spoken = activity.rows.filter((row) => row.type === "comment");
	const more = spoken.filter((row) => Object.keys(row.event_data ?? {}).length);
	const commentLine = start(
		"activity (comments)",
		"comment",
		spoken,
		more.length ? { event_data: more.length } : {},
	);
	const commentRows: Row[] = [];
	for (const row of under(commentLine, spoken, tickets, "task_id", NO_TICKET)) {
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
			...same(row),
			ticket_id: tickets.get(row.task_id),
			body: text(row.content),
			created_by:
				!row.user_id && row.external_user_name
					? `${row.external_source ?? "outside"}:${row.external_user_name}`
					: person(row.user_id),
			updated_at: row.updated_at,
		});
	}
	await bring(to, commentLine, commentRows);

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
		// A ticket that moved names both boards, and the status it had on each. Kaneo
		// has called a board a project, and has left out which boards they were.
		const secret = Object.keys(payload).filter((name) =>
			lost.has(payload[name]),
		);
		for (const [side, status] of [
			["from", "oldStatus"],
			["to", "newStatus"],
		]) {
			const names = ["BoardId", "ProjectId"].map((name) => side + name);
			const ids = names.map((name) => payload[name]).filter(Boolean);
			if (row.type !== "moved" && !ids.length) continue;
			if (ids.some((id) => boards.has(id)))
				for (const name of names) payload[name] = boards.get(payload[name]);
			else
				secret.push(...names, `${side}BoardName`, `${side}ProjectName`, status);
		}
		if (secret.some((name) => payload[name] !== undefined))
			note(
				activityLine,
				"named a board or ticket that did not come across: that is left out",
				row.id,
			);
		for (const name of secret) delete payload[name];
		for (const name of ["newAssigneeId", "targetUserId", "resolvedBy"])
			if (typeof payload[name] === "string")
				payload[name] = person(payload[name]);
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
			...same(row),
			ticket_id: tickets.get(row.task_id),
			type: row.type,
			payload,
			actor_principal_id: row.user_id && person(row.user_id),
		});
	}
	await bring(to, activityLine, activityRows);

	const members = new Set(
		(
			await from`SELECT user_id FROM organization_member WHERE organization_id = ${ext}`
		).map((row) => row.user_id),
	);
	/** A follower or a grant is nothing but the person: without one it waits for a
	 * run whose map has them. */
	const ofMembers = (line: Line, rows: Row[]) =>
		rows.filter((row) => {
			if (!members.has(row.user_id)) {
				leave(line, "is of a person who is not in the organization", row.id);
				return false;
			}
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
		to,
		followerLine,
		ofMembers(
			followerLine,
			under(followerLine, followers, tickets, "task_id", NO_TICKET),
		).map((row) => ({
			...same(row),
			ticket_id: tickets.get(row.task_id),
			principal_id: users.get(row.user_id),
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
		to,
		grantLine,
		ofMembers(grantLine, grants).map((row) => ({
			...same(row),
			principal_id: users.get(row.user_id),
			resource_type: row.resource_type,
			resource_id: resources[row.resource_type].get(row.resource_id),
			capability: row.privilege,
		})),
	);

	const { rows: assets, line: fileLine } = await load("asset", "file");
	/** Where a link to each of them leads now. */
	const here = new Map<string, string>();
	const fetched = async (row: Row) => {
		if (row.repo_id) return "is of a repository: no table for those here yet";
		if (!tickets.has(row.task_id)) return NO_TICKET;
		// A ticket may have moved from a board that not everybody sees.
		if (!boards.has(row.board_id))
			return "its ticket came across, but Kaneo has it on a board that did not";
		if (!files)
			return "no directory with the files was given (--files): it stays in Kaneo";
		return bytesOf(files.root, row.object_key, row.size);
	};
	for (const row of assets) {
		const found = await fetched(row);
		if (typeof found === "string") {
			leave(fileLine, found, `${JSON.stringify(row.object_key)} (${row.id})`);
			continue;
		}
		if (!row.created_by) note(fileLine, NO_MAKER, row.id);
		const made = await bring(to, fileLine, [
			{
				id: row.id,
				...same(row),
				ticket_id: tickets.get(row.task_id),
				name: row.filename,
				bytes: `\\x${found.toString("hex")}`,
				created_by: person(row.created_by),
			},
		]);
		const id = made.get(row.id) as string;
		here.set(row.id, filePath(org, id, await sizeOf(found)));
	}
	// Only now is it known which files there are, and under which id.
	const known = new Set(assets.map((row) => row.id));
	for (const { at, id, ref, body } of await to`SELECT * FROM (
			SELECT 'board' AS at, id, 'board ' || name AS ref, description AS body
				FROM board WHERE org_id = ${org}
			UNION ALL SELECT 'milestone', id, 'milestone ' || name, description
				FROM milestone WHERE org_id = ${org}
			UNION ALL SELECT 'project', id, 'project ' || name, description
				FROM project WHERE org_id = ${org}
			UNION ALL SELECT 'ticket', id, key || '-' || number, description
				FROM ticket WHERE org_id = ${org}
			UNION ALL SELECT 'comment', c.id, key || '-' || number || ' comment ' || c.id, body
				FROM comment c JOIN ticket t ON t.id = ticket_id WHERE c.org_id = ${org}
			UNION ALL SELECT 'activity', a.id, key || '-' || number || ' activity ' || a.id,
					payload->>'content'
				FROM activity a JOIN ticket t ON t.id = ticket_id WHERE a.org_id = ${org}
					AND jsonb_typeof(payload->'content') = 'string'
			-- What is no text there, only to name what it holds.
			UNION ALL SELECT '', a.id, key || '-' || number || ' activity ' || a.id,
					(payload->'content')::text
				FROM activity a JOIN ticket t ON t.id = ticket_id WHERE a.org_id = ${org}
					AND jsonb_typeof(payload->'content') <> 'string'
		) texts WHERE body LIKE '%/api/asset/%' ORDER BY at DESC, ref`) {
		const now = relinked(body, files?.addresses ?? [], (named, link) => {
			const ours = link && at !== "";
			// Where it is no link, an underscore behind it may belong to the text.
			const asset = ours || known.has(named) ? named : named.replace(/_+$/, "");
			const file = here.get(asset);
			const what =
				file && ours
					? "links in texts lead to the file here now"
					: file
						? "look at these: the address of a file that came across is as it was, for it is of another server than --kaneo-url says, or where no link can be, as in code, or in a text that is left whole"
						: ours || known.has(asset)
							? "links to a file that did not come across are as they were"
							: undefined;
			if (what) note(fileLine, what, `${ref} (${asset})`);
			return ours ? file : undefined;
		});
		if (now === body) continue;
		if (at === "activity")
			await to`UPDATE activity SET payload =
				jsonb_set(payload, '{content}', to_jsonb(${now}::text)) WHERE id = ${id}`;
		else
			await to`UPDATE ${to(at)} SET
				${to(at === "comment" ? "body" : "description")} = ${now} WHERE id = ${id}`;
	}

	return { lines, strangers };
}

/** Takes a run back. */
class Undone extends Error {}

/** What an error may say. That of a connection names the server, and PostgreSQL's
 * detail of a broken CHECK is the whole row. */
// biome-ignore lint/suspicious/noExplicitAny: whatever was thrown
export function said(error: any): string {
	if (error?.name !== "PostgresError" && error?.code)
		return `the connection to a database failed (${error.code})`;
	const detail = error?.code === "23505" ? ` ${error.detail}` : "";
	return `${error?.message ?? error}${detail}`;
}

/** Imports every org of `source` that is on the map, or only `org` (its id or slug
 * in Kaneo), in one transaction: all of them, or nothing. */
export async function importKaneo(input: {
	source: Sql;
	target: Sql;
	map: IdMap;
	org?: string;
	dryRun?: boolean;
	/** Kaneo's files (`sourceOf`). Without them they stay there, and are named. */
	files?: Source;
}): Promise<Report> {
	const { source, target, map, dryRun = false } = input;
	const report: Report = { dryRun, orgs: [], missing: [], tables: [] };
	/** Everything of Kaneo's is read here: one moment of it, and nothing written. */
	const all = async (from: Tx, to: Tx) => {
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
		// Kaneo's own release line left the migration of project_board out.
		const [{ without }] =
			await from`SELECT to_regclass('project_board') IS NULL AS without`;
		// Also those that this login has no right on, which information_schema leaves
		// out. One whose policies hold for this login may hide rows from it. A later
		// Kaneo has the rows of its data tables in a schema of their own. The rows of
		// a partition are counted with its table.
		const tables = await from`SELECT nspname AS schema, relname AS name,
				nspname = current_schema() AS main,
				CASE WHEN nspname = current_schema() THEN '' ELSE nspname || '.' END || relname AS label,
				has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT')
					AND NOT row_security_active(c.oid) AS readable
			FROM pg_class c JOIN pg_namespace n ON n.oid = relnamespace
			WHERE nspname IN (current_schema(), 'kaneo_tables')
				AND relkind IN ('r', 'p') AND NOT relispartition
			ORDER BY main DESC, relname`;
		const unread = [
			...Object.keys(SOURCES).filter(
				(table) =>
					!tables.some(({ main, name }) => main && name === table) &&
					!(without && table === "project_board"),
			),
			...tables.filter(({ readable }) => !readable).map(({ label }) => label),
		];
		if (unread.length)
			throw new Error(
				`Kaneo's ${unread.join(", ")} cannot be read: is it Kaneo's database, and may the login read every row of every table?`,
			);
		if (without)
			report.tables.push({
				table: "project_board",
				rows: 0,
				reason: "this Kaneo does not have it",
			});
		const orgs = await from`SELECT o.id, o.name, o.slug,
			(SELECT count(*)::int FROM board WHERE organization_id = o.id) AS boards,
			(SELECT count(*)::int FROM task JOIN board ON board.id = task.board_id
				WHERE organization_id = o.id) AS tickets
			FROM organization o
			${input.org !== undefined ? from`WHERE ${input.org} IN (o.id, o.slug)` : from``} ORDER BY o.id`;
		if (input.org !== undefined && orgs.length !== 1)
			throw new Error(
				orgs.length
					? `--org ${input.org} fits two organizations: ${orgs.map((one) => `${one.name} (${one.slug}, ${one.id})`).join(" and ")}`
					: `Kaneo has no organization ${input.org}`,
			);
		for (const { schema, name, main, label } of tables) {
			if (main && Object.hasOwn(SOURCES, name)) continue;
			const [{ rows }] = await from.unsafe(
				`SELECT count(*)::int AS rows FROM ${quoted(schema)}.${quoted(name)}`,
			);
			const reason = main
				? (NOT_IMPORTED.get(name) ?? "this import does not know the table")
				: "of the data tables: later (phase 2)";
			report.tables.push({ table: label, rows, reason });
		}
		for (const { id: ext, name, slug, boards, tickets } of orgs) {
			const id = map.orgs.get(ext);
			if (!id) {
				report.missing.push({ ext, name, slug, boards, tickets });
				continue;
			}
			const error = await refusal(to, ext, id);
			report.orgs.push({
				ext,
				name,
				slug,
				id,
				lines: [],
				strangers: {},
				error,
			});
		}
		if (report.orgs.some(({ error }) => error)) throw new Undone();
		// All of them first: a ticket may have moved from one to another.
		const had = new Map<string, string[]>();
		for (const { ext, id } of report.orgs) {
			const old =
				await to`SELECT import_source FROM ticket WHERE org_id = ${id}`;
			had.set(
				id,
				old.map((row) => row.import_source),
			);
			await clear(to, ext, id);
		}
		for (const org of report.orgs)
			try {
				// PostgreSQL keeps its plan for checking a reference. The one from a
				// small org reads all tickets for every activity of a large one.
				await to`DISCARD PLANS`;
				Object.assign(
					org,
					await importOrg(
						from,
						to,
						catalog,
						org.ext,
						org.id,
						map.users,
						input.files,
					),
				);
				const gone = await from`SELECT t.id, o.name FROM task t
					JOIN board b ON b.id = t.board_id
					JOIN organization o ON o.id = b.organization_id
					WHERE t.id = ANY(${had.get(org.id) ?? []}) AND t.deleted_at IS NULL
						AND o.id <> ALL(${report.orgs.map(({ ext }) => ext)}) ORDER BY t.id`;
				for (const { id, name } of gone)
					note(
						org.lines.find((line) => line.from === "task") as Line,
						`was here, and was moved in Kaneo to ${name}, which this run does not import: it is in no org here until a run brings that one`,
						id,
					);
			} catch (error) {
				org.error = said(error);
				throw new Undone();
			}
	};
	await target
		.begin(async (to) => {
			// One import at a time, and the later one reads the later Kaneo.
			await to`SELECT pg_advisory_xact_lock(7414030915)`;
			await to`SET LOCAL TimeZone = 'UTC'`;
			await source.begin("isolation level repeatable read read only", (from) =>
				all(from, to),
			);
			if (dryRun) throw new Undone();
		})
		.catch((error) => {
			if (!(error instanceof Undone)) throw error;
		});
	return report;
}

/** The report as text, with every row that was left out or changed. */
export function printed(report: Report) {
	const out: string[] = [];
	const list = (what: string, refs: string[]) => {
		// That is how it always is, and loses nothing.
		const which = what.endsWith(ONE_LABEL);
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
	const failed = report.orgs.some(({ error }) => error);
	if (failed) out.push("NOTHING WAS WRITTEN: a run is all or nothing.", "");
	else if (report.dryRun) out.push("DRY RUN: nothing was written.", "");
	for (const { ext, name, slug, id, lines, strangers, error } of report.orgs) {
		out.push(`Organization ${name} (${slug}, ${ext}), here ${id}`);
		if (failed) {
			out.push(
				`  ${error ?? "nothing against it, but not imported either"}`,
				"",
			);
			continue;
		}
		row(["", "read", "created", "left out"]);
		for (const line of lines) {
			row([
				`${line.from} -> ${line.to}`,
				...[line.read, line.created, line.leftOut],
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
	if (failed)
		out.push(
			"An import replaces all of an org: where people work, rehearse on a copy of the database. --org <id or slug> imports one of the others alone.",
			"",
		);
	for (const { ext, name, slug, boards, tickets } of report.missing)
		out.push(
			`Organization ${name} (${slug}, ${ext}) is not on the map: its ${boards} boards and ${tickets} tickets were NOT imported.`,
			"",
		);
	out.push("Not imported, counted over all organizations:");
	for (const { table, rows, reason } of report.tables)
		out.push(
			`  ${`${table}`.padEnd(34)}${String(rows).padStart(8)}  ${reason}`,
		);
	return out.join("\n");
}
