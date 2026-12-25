import { Effect } from "effect";
import { areas } from "./areas";
import type { Sql } from "./db";

/** A table, sequence or function in `public`, or `public` itself, and one right
 * on it that somebody other than its owner has. A thing nobody else has a right
 * on is there once, without one. */
type Held = {
	kind: "TABLE" | "SEQUENCE" | "ROUTINE" | "SCHEMA";
	name: string;
	column: string | null;
	owner: string;
	right: string | null;
	holder: string | null;
	/** Whether the holder is the runtime role. */
	runtime: boolean | null;
	passes_on: boolean | null;
	take_back: string;
};

/** Read from PostgreSQL's own lists, so a right that a later version adds counts
 * too. An empty list means the defaults, which give something away for functions
 * only: everybody may call one. An extension's things are its own. */
const held = (sql: Sql, role: string | null) => sql<Held>`
	WITH thing(class, oid, kind, name, "column", ref, owner, acl) AS (
		SELECT 'pg_class'::regclass, oid, CASE relkind WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END,
			relname::text, NULL, oid::regclass::text, relowner, relacl
		FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
		UNION ALL
		SELECT 'pg_class'::regclass, c.oid, 'TABLE', c.relname, a.attname::text, c.oid::regclass::text, c.relowner, a.attacl
		FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
		WHERE c.relnamespace = 'public'::regnamespace AND a.attacl IS NOT NULL AND NOT a.attisdropped
		UNION ALL
		SELECT 'pg_proc'::regclass, oid, 'ROUTINE', proname, NULL, oid::regprocedure::text, proowner, coalesce(proacl, acldefault('f', proowner))
		FROM pg_proc WHERE pronamespace = 'public'::regnamespace
		UNION ALL
		SELECT 'pg_namespace'::regclass, oid, 'SCHEMA', nspname, NULL, nspname, nspowner, nspacl
		FROM pg_namespace WHERE nspname = 'public'
	)
	SELECT t.kind, t.name, t."column", pg_get_userbyid(t.owner)::text AS owner, r.privilege_type AS "right", h.holder,
		r.grantee = (SELECT oid FROM pg_roles WHERE rolname = ${role}) AS runtime, r.is_grantable AS passes_on,
		format('REVOKE %s%s ON %s %s FROM %s CASCADE',
			r.privilege_type, ' (' || quote_ident(t."column") || ')', t.kind, t.ref, h.holder) AS take_back
	FROM thing t
	LEFT JOIN LATERAL aclexplode(t.acl) r ON r.grantee <> t.owner
		-- Everybody may look into the schema. What is in it is what counts.
		AND NOT (t.kind = 'SCHEMA' AND r.grantee = 0 AND r.privilege_type = 'USAGE')
	LEFT JOIN LATERAL (
		SELECT CASE r.grantee WHEN 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(r.grantee)) END AS holder
	) h ON true
	WHERE NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = t.class AND d.objid = t.oid AND d.deptype = 'e')
	ORDER BY t.name, t."column", 5, 6`;

const bare = (name: string) => name.replaceAll('"', "");
/** What a build says there is: its tables, and the runtime role's rights, one
 * line for each right and column. */
type Lists = { tables: string[]; rights: string[] };
/** `table RIGHT`, or `table(column) RIGHT`. */
const line = ({ name, column, right }: Held) =>
	`${name}${column ? `(${column})` : ""} ${right}`;
/** This build's. A grant that is read wrongly here is not what PostgreSQL made
 * of it, so nothing starts. */
const ours = (): Lists => ({
	tables: areas.flatMap((area) => Object.keys(area.restore)).map(bare),
	rights: [
		"public USAGE",
		...areas
			.flatMap((area) => Object.entries(area.grants ?? {}))
			.flatMap(([table, list]) =>
				[...list.matchAll(/(\w+)(?:\s*\(([^)]*)\))?/g)].flatMap(
					([, right, columns]) =>
						columns === undefined
							? [`${table} ${right}`]
							: columns
									.split(",")
									.map((column) => `${table}(${column.trim()}) ${right}`),
				),
			)
			.map(bare),
	],
});
/** Those of the build that migrated last. It left them as the comment of
 * `auth_migration`, which only the owner can write. */
const recorded = Effect.fnUntraced(function* (sql: Sql) {
	const [row] = yield* sql<{ text: string | null }>`
		SELECT obj_description('auth_migration'::regclass, 'pg_class') AS text`;
	return row?.text ? (JSON.parse(row.text) as Lists) : ours();
});
const isListed = (one: Held, rights: Set<string>) =>
	one.runtime === true && !one.passes_on && rights.has(line(one));

function refuse(reason: string, lines: readonly string[]) {
	const all = [...new Set(lines)];
	const more = all.length > 12 ? `; and ${all.length - 12} more` : "";
	if (all.length)
		throw new Error(`${reason}: ${all.slice(0, 12).join("; ")}${more}`);
}

/** Refuses a database with more tables than the areas name, or fewer, or with
 * one that is somebody else's, for an owner needs no right. With a role, refuses
 * unless it has exactly the rights that the areas list and nobody else has any.
 * Runs in a migration and at every startup. `newer`: the database has steps of
 * a later build, so that build's lists count; this one's are still needed.
 *
 * Not seen here: superusers, whoever owns the database or is a member of the
 * tables' owner or of `pg_read_all_data` and its like, and what a view in
 * another schema or a function there gives away. */
export const assertRights = Effect.fnUntraced(function* (
	sql: Sql,
	role?: string,
	newer = false,
) {
	const all = yield* held(sql, role ?? null);
	const { tables, rights } = newer ? yield* recorded(sql) : ours();
	const found = all.filter((one) => one.kind === "TABLE");
	refuse(
		"foreign_tables",
		found.map((one) => one.name).filter((name) => !tables.includes(name)),
	);
	refuse(
		"missing_tables",
		tables.filter((name) => !found.some((one) => one.name === name)),
	);
	const owner = found.find((one) => one.name === "auth_migration")?.owner;
	refuse(
		"wrong_owner",
		all
			.filter((one) => one.kind !== "SCHEMA" && one.owner !== owner)
			.map((one) => `${one.name} belongs to ${one.owner}, not ${owner}`),
	);
	if (!role) return;

	const allowed = new Set(rights);
	const missing = new Set([...rights, ...ours().rights]);
	const wrong: string[] = [];
	for (const one of all)
		if (isListed(one, allowed)) missing.delete(line(one));
		else if (one.right)
			wrong.push(
				`${line(one)}${one.passes_on ? " WITH GRANT OPTION" : ""} is held by ${one.holder}`,
			);
	for (const right of missing) wrong.push(`${right} is missing for ${role}`);
	// A member of the role has all of its rights. Since PostgreSQL 16 whoever
	// creates a role is one that has none, until it gives them to itself. A role
	// that cannot log in is there for its members.
	const members = yield* sql<{ name: string }>`
		SELECT u.rolname::text AS name FROM pg_auth_members m
		JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
		WHERE r.rolname = ${role} AND r.rolcanlogin AND NOT u.rolsuper
			AND (coalesce((to_jsonb(m)->>'inherit_option')::boolean, true) OR coalesce((to_jsonb(m)->>'set_option')::boolean, true))
		ORDER BY 1`;
	for (const { name } of members) wrong.push(`${name} is a member of ${role}`);
	refuse("wrong_rights", wrong);
});

/** The owner's half, in the migration's transaction: takes back every right
 * that no area lists, whoever has it, and gives the runtime role those that one
 * does. PostgreSQL only warns when it cannot do either, so it compares. */
export const setRights = Effect.fnUntraced(function* (sql: Sql, role: string) {
	const lists = ours();
	const rights = new Set(lists.rights);
	// None of these statements takes a bound value. The names in them are quoted
	// by PostgreSQL or this code's own, and `migrateAuth` has checked the role's.
	for (const one of yield* held(sql, role))
		if (one.right && !isListed(one, rights)) yield* sql.unsafe(one.take_back);
	yield* sql.unsafe(`GRANT USAGE ON SCHEMA public TO "${role}"`);
	for (const area of areas)
		for (const [table, privileges] of Object.entries(area.grants ?? {}))
			yield* sql.unsafe(`GRANT ${privileges} ON ${table} TO "${role}"`);
	yield* assertRights(sql, role);
	const [record] = yield* sql<{ text: string }>`
		SELECT format('COMMENT ON TABLE auth_migration IS %L', ${JSON.stringify(lists)}::text) AS text`;
	yield* sql.unsafe(record.text);
});
