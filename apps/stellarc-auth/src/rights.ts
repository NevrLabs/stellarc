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
		-- A dropped column may keep its list before PostgreSQL 17.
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
		-- The schema may be somebody else's: the tables' owner makes tables in it.
		AND NOT (t.kind = 'SCHEMA' AND r.grantee = (SELECT relowner FROM pg_class WHERE oid = to_regclass('public.auth_migration')))
	LEFT JOIN LATERAL (
		SELECT CASE r.grantee WHEN 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(r.grantee)) END AS holder
	) h ON true
	WHERE NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = t.class AND d.objid = t.oid AND d.deptype = 'e')
	ORDER BY t.name, t."column", 5, 6`;

/** Everybody may look into the schema. What is in it is what counts. */
const isOpen = (one: Held) =>
	one.kind === "SCHEMA" && one.holder === "PUBLIC" && one.right === "USAGE";

/** A table's name without the quotes that SQL wants. */
export const bare = (name: string) => name.replaceAll('"', "");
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
		SELECT obj_description('public.auth_migration'::regclass, 'pg_class') AS text`;
	if (!row?.text) return ours();
	try {
		const { tables, rights } = JSON.parse(row.text) as Lists;
		if (Array.isArray(tables) && Array.isArray(rights))
			return { tables, rights };
	} catch {}
	throw new Error(
		"bad_record: the comment of auth_migration is not what a migration left there. Run the newer build's",
	);
});
const isListed = (one: Held, rights: Set<string>) =>
	one.runtime === true && !one.passes_on && rights.has(line(one));

function refuse(reason: string, lines: readonly string[]) {
	const all = [...new Set(lines)];
	const more = all.length > 12 ? `; and ${all.length - 12} more` : "";
	if (!all.length) return;
	// A backup from before the step `instance-secret`, which the previous build
	// makes: its key is plain, so no secret could be proven against it here.
	if (
		reason === "missing_tables" &&
		all.length === 1 &&
		all[0] === "auth_secret"
	)
		throw new Error(
			"missing_tables: auth_secret. This database is from before the step instance-secret: open it with the build that made the backup (restored), then run the owner migration with this one (README, Backup and restore)",
		);
	throw new Error(`${reason}: ${all.slice(0, 12).join("; ")}${more}`);
}

/** Before anything else is asked of the database, by whoever is connected.
 * PostgreSQL prefers a function or operator in `public` that fits exactly to its
 * own, and would run it as us. So this looks in `pg_catalog` alone, and refuses
 * what somebody other than the tables' owner left: functions and operators in
 * `public`, triggers on the tables and foreign keys to them, which stay when the
 * right that made them is gone, and the schema itself. A superuser's functions
 * pass here, because an extension's are; `assertRights` refuses the others.
 *
 * Leaves the transaction with `public` alone to look in. `migrating`: the
 * connection must be the tables' owner's.
 *
 * ponytail: who can still create things while this runs may be a moment late to
 * be seen. Only taking CREATE away before the migration helps against that. */
export const assertNoStrangers = Effect.fnUntraced(function* (
	sql: Sql,
	migrating = false,
) {
	// What names no schema, the steps and Better Auth included, means `public`, and
	// nothing else may come before PostgreSQL's own. So this names them itself.
	const [at] = yield* sql<{
		path: string;
	}>`SELECT pg_catalog.array_to_string(pg_catalog.current_schemas(false), ', ') AS path`;
	if (at?.path !== "public")
		throw new Error(`wrong_schema: ${at?.path || "none"}, not public`);
	yield* sql`SET LOCAL search_path = pg_catalog`;
	const [who] = yield* sql<{ me: string; owner: string | null }>`
		SELECT current_user::text AS me, (
			SELECT pg_get_userbyid(relowner)::text FROM pg_class WHERE oid = to_regclass('public.auth_migration')
		) AS owner`;
	if (migrating && who.owner && who.owner !== who.me)
		throw new Error(
			`wrong_owner: the tables belong to ${who.owner}. Run the migration as that role, not as ${who.me}`,
		);
	const owner = who.owner ?? (migrating ? who.me : null);
	// Without tables there is nothing to start on: the ledger's check says so.
	if (owner) {
		const left = yield* sql<{ what: string }>`
			WITH ours AS (SELECT oid FROM pg_roles WHERE rolname = ${owner}),
			trusted AS (SELECT oid FROM pg_roles WHERE rolsuper UNION SELECT oid FROM ours)
			SELECT format('function %s of %s', oid::regprocedure, pg_get_userbyid(proowner)) AS what
			FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proowner NOT IN (SELECT oid FROM trusted)
			UNION ALL
			SELECT format('operator %s of %s', oid::regoperator, pg_get_userbyid(oprowner))
			FROM pg_operator WHERE oprnamespace = 'public'::regnamespace AND oprowner NOT IN (SELECT oid FROM trusted)
			UNION ALL
			-- One of ours is named like its function, after its table, and is the only
			-- one with that function. Nothing says who made a trigger, and its WHEN may
			-- call anything.
			SELECT format('%s, a function of %s', pg_get_triggerdef(t.oid), pg_get_userbyid(p.proowner))
			FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
			WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal
				AND (p.pronamespace <> c.relnamespace OR t.tgqual IS NOT NULL
					OR t.tgname <> p.proname OR NOT starts_with(t.tgname::text, c.relname || '_')
					OR EXISTS (SELECT 1 FROM pg_trigger o WHERE o.tgfoid = t.tgfoid AND o.oid <> t.oid))
			UNION ALL
			-- The owner of a table in public is compared, but not an extension's. What
			-- extensions have between their own tables is theirs.
			SELECT format('foreign key %I from %s of %s to %s', k.conname, k.conrelid::regclass, pg_get_userbyid(f.relowner), k.confrelid::regclass)
			FROM pg_constraint k JOIN pg_class c ON c.oid = k.confrelid JOIN pg_class f ON f.oid = k.conrelid
			WHERE k.contype = 'f' AND c.relnamespace = 'public'::regnamespace
				AND (f.relnamespace <> 'public'::regnamespace
					OR EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = f.oid AND d.deptype = 'e'))
				AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
				AND f.relowner NOT IN (SELECT oid FROM ours)
			UNION ALL
			SELECT format('schema public of %s', pg_get_userbyid(nspowner))
			FROM pg_namespace WHERE nspname = 'public' AND nspowner NOT IN (SELECT oid FROM trusted)
				AND nspowner <> 'pg_database_owner'::regrole
				AND nspowner <> (SELECT datdba FROM pg_database WHERE datname = current_database())
			ORDER BY 1`;
		refuse(
			"foreign_objects",
			left.map((one) => one.what),
		);
	}
	yield* sql`SET LOCAL search_path = public`;
});

/** Refuses a database with more tables than the areas name, or fewer, or with
 * one that is somebody else's, for an owner needs no right. With a role, refuses
 * unless it has exactly the rights that the areas list and nobody else has any.
 * Runs in a migration and at every startup, after `assertNoStrangers` and in a
 * transaction like it. `newer`: the database has steps of
 * a later build, so that build's lists count; this one's are still needed.
 *
 * Not seen here: superusers, logins with REPLICATION, whoever owns the database,
 * is a member of the tables' owner or of `pg_read_all_data` and its like, or may
 * add members to the runtime role, what a view in another schema or a function
 * there gives away, and what a former owner of a table left on it. */
export const assertRights = Effect.fnUntraced(function* (
	sql: Sql,
	role?: string,
	newer = false,
) {
	yield* sql`SET LOCAL search_path = pg_catalog`;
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
	if (!role) return yield* sql`SET LOCAL search_path = public`;

	const allowed = new Set(rights);
	const missing = new Set([...rights, ...ours().rights]);
	const wrong: string[] = [];
	for (const one of all)
		if (isListed(one, allowed) || isOpen(one)) {
			missing.delete(line(one));
			// A later build may give the whole table where this one names columns.
			if (!one.column)
				for (const right of missing)
					if (right.replace(/\(.*\)/, "") === line(one)) missing.delete(right);
		} else if (one.right)
			wrong.push(
				`${line(one)}${one.passes_on ? " WITH GRANT OPTION" : ""} is held by ${one.holder}`,
			);
	for (const right of missing) wrong.push(`${right} is missing for ${role}`);
	// A member of the role has all of its rights. Since PostgreSQL 16 whoever
	// creates a role is one that has none, until it gives them to itself.
	const members = yield* sql<{ name: string }>`
		SELECT u.rolname::text AS name FROM pg_auth_members m
		JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
		WHERE r.rolname = ${role} AND NOT u.rolsuper
			AND (coalesce((to_jsonb(m)->>'inherit_option')::boolean, true) OR coalesce((to_jsonb(m)->>'set_option')::boolean, true))
		ORDER BY 1`;
	for (const { name } of members) wrong.push(`${name} is a member of ${role}`);
	refuse("wrong_rights", wrong);
	yield* sql`SET LOCAL search_path = public`;
});

/** The owner's half, in the migration's transaction: takes back every right
 * that no area lists, whoever has it, and gives the runtime role those that one
 * does. PostgreSQL only warns when it cannot do either, so it compares. */
export const setRights = Effect.fnUntraced(function* (sql: Sql, role: string) {
	const lists = ours();
	const rights = new Set(lists.rights);
	// None of these statements takes a bound value. The names in them are quoted
	// by PostgreSQL or this code's own, and `migrateAuth` has checked the role's.
	yield* sql`SET LOCAL search_path = pg_catalog`;
	for (const one of yield* held(sql, role))
		if (one.right && !isListed(one, rights) && !isOpen(one))
			yield* sql.unsafe(one.take_back);
	yield* sql`SET LOCAL search_path = public`;
	yield* sql.unsafe(`GRANT USAGE ON SCHEMA public TO "${role}"`);
	for (const area of areas)
		for (const [table, privileges] of Object.entries(area.grants ?? {}))
			yield* sql.unsafe(`GRANT ${privileges} ON ${table} TO "${role}"`);
	yield* assertRights(sql, role);
	const [record] = yield* sql<{ text: string }>`
		SELECT format('COMMENT ON TABLE auth_migration IS %L', ${JSON.stringify(lists)}::text) AS text`;
	yield* sql.unsafe(record.text);
});
