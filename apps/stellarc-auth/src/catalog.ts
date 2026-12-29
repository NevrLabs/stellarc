import { Effect } from "effect";
import {
	type Area,
	type Client,
	json,
	MAX_LIST,
	permissions,
	Refused,
} from "./area";
import { audit } from "./audit";
import { known, parameters, precondition } from "./conventions";
import {
	assertConstraint,
	assertIndex,
	run,
	SNAPSHOT,
	type Sql,
	transaction,
} from "./db";
import { instanceId } from "./instance";

/** What each app has registered. The app adds to it and says what it no longer
 * uses; it never takes a permission away. */
export const area: Area = {
	restore: { auth_permission: "keep" },
	grants: {
		// Never deleted or renamed: that would be somebody's access. `FOR KEY SHARE`
		// needs the right to update one column.
		auth_permission:
			"SELECT, INSERT (app, permission), UPDATE (unlisted_since)",
	},
	events: {
		"app.manifest": {
			says: "An app changed its list of permissions",
			to: "platform",
		},
		"org.ceiling_prune": {
			says: "An update took what no app had registered out of what an organization may be granted",
		},
		"org.role_grants_prune": {
			says: "An update took what no app had registered out of an organization's roles",
		},
	},
	/** That a grant names what an app has, and an app only what is its own. */
	async assertReady(sql) {
		await assertIndex(
			sql,
			"catalog",
			"CREATE UNIQUE INDEX auth_permission_name ON public.auth_permission USING btree (permission)",
		);
		for (const [table, name, made] of [
			[
				"auth_permission",
				"auth_permission_prefix",
				"CHECK ((split_part(permission, ':'::text, 1) = app))",
			],
			["auth_org_ceiling", "auth_org_ceiling_registered", REGISTERED],
			["auth_role_grant", "auth_role_grant_registered", REGISTERED],
		])
			await assertConstraint(sql, "catalog", table, name, made);
	},
	routes: ({ apps, sql }) => [
		{
			method: "GET",
			path: "/v1/apps/:app/manifest",
			deny: "manage.deny",
			caller: "app",
			async answer({ client, params, query }) {
				// Not on a database that was restored under this service, as the
				// decisions read it.
				await run(instanceId(sql));
				ownList(client, params.app);
				return json(await apps.readManifest(client.clientId, query));
			},
		},
		{
			method: "PUT",
			path: "/v1/apps/:app/manifest",
			deny: "manage.deny",
			caller: "app",
			async answer({ client, params, body, request }) {
				await run(instanceId(sql));
				ownList(client, params.app);
				return json(
					await apps.registerManifest(
						client.clientId,
						await body(),
						request.headers.get("if-match") ?? undefined,
					),
				);
			},
		},
	],
};

const REGISTERED =
	"FOREIGN KEY (permission) REFERENCES auth_permission(permission)";

/** An app reads and sends its own list only. */
function ownList(client: Client, app: string) {
	if (client.app !== app) throw new Refused(403, "app_client_mismatch");
	if (!client.scopes.includes("apps:register"))
		throw new Refused(403, "apps_register_scope_required");
}

/** Refuses a permission that no app has registered: when an app did, somebody
 * would be granted it without anyone deciding that. The foreign keys refuse it
 * too, without saying which.
 *
 * Whoever deletes a permission locks its app's row, so that no list comes
 * between, and then its own `FOR UPDATE`, in this order. Then either they came
 * first and it is not found, or they wait for this commit and see the grant. An
 * app that sends its list and a grant don't wait for each other. After the org's
 * lock, and before a row that names a permission is touched: whoever deletes one
 * takes those rows last. */
export const requireRegistered = Effect.fnUntraced(function* (
	sql: Sql,
	list: readonly string[],
) {
	const registered = (yield* sql<{ permission: string }>`
		SELECT permission FROM auth_permission WHERE permission = ANY(${list}::text[])
		ORDER BY permission FOR KEY SHARE`).map(({ permission }) => permission);
	const unknown = list.filter((permission) => !registered.includes(permission));
	if (unknown.length)
		throw new Refused(409, "unknown_permission", { permissions: unknown });
});

/** All that an app has registered, what it no longer lists too. */
const registeredBy = (sql: Sql, app: string) =>
	sql<{ permission: string; unlisted_since: Date | null }>`
		SELECT permission, unlisted_since FROM auth_permission
		WHERE app = ${app} ORDER BY permission COLLATE "C"`;

type App = { app: string; version: number };
/** The app with this client, or a refusal: it is none. */
function only([row]: readonly App[]) {
	if (!row) throw new Refused(403, "app_client_mismatch");
	return { ...row, etag: `"${row.version}"` };
}

/** An `If-Match` that names a version, whichever. */
const VERSION = /^(?:\*|"(?:0|[1-9]\d*)")$/;

export const catalogStore = (sql: Sql) => ({
	/** For the app itself, identified by its client id. */
	readManifest: (clientId: string, query: URLSearchParams) =>
		transaction(
			sql,
			Effect.gen(function* () {
				parameters(query, []);
				const { app, version, etag } = only(
					yield* sql<App>`SELECT app, version FROM auth_app WHERE client_id = ${clientId}`,
				);
				return {
					app,
					version,
					permissions: yield* registeredBy(sql, app),
					etag,
				};
			}),
			SNAPSHOT,
		),

	/** The app sends the list of what it uses, identified by its client id. What
	 * is new in it is added. What it lacks stays, keeps working and is marked: an
	 * older build of the app may have sent it. `ifMatch` is the version the list
	 * was made for, `"<n>"`, or `*` for the first one. An app sends its list
	 * whenever it starts, so one that changes nothing is fine for any version. */
	registerManifest: (
		clientId: string,
		body: Record<string, unknown>,
		ifMatch?: string,
	) =>
		transaction(
			sql,
			Effect.gen(function* () {
				// Inside the transaction: a restore between the route's read and this
				// write must not land the list on the restored database.
				yield* instanceId(sql);
				const next = permissions(known(body, ["permissions"]).permissions);
				// One list of an app at a time. Not `FOR UPDATE`: whoever opens a session
				// for the app would wait.
				const { app, version, etag } = only(
					yield* sql<App>`
						SELECT app, version FROM auth_app WHERE client_id = ${clientId} FOR NO KEY UPDATE`,
				);
				if (next.some((permission) => !permission.startsWith(`${app}:`)))
					throw new Refused(400, "invalid_permissions");
				precondition({ match: ifMatch });

				/** What is registered, and whether it is listed. */
				const before = new Map(
					(yield* registeredBy(sql, app)).map((row) => [
						row.permission,
						row.unlisted_since === null,
					]),
				);
				const added = next.filter((permission) => !before.has(permission));
				const relisted = next.filter(
					(permission) => before.get(permission) === false,
				);
				const unlisted = [...before.keys()].filter(
					(permission) => before.get(permission) && !next.includes(permission),
				);
				const changes = { added, relisted, unlisted };
				const same = !added.length && !relisted.length && !unlisted.length;
				if (same && VERSION.test(String(ifMatch)))
					return { app, version, etag, permissions: next, ...changes };
				if (ifMatch === "*" ? version > 0 : ifMatch !== etag)
					throw new Refused(412, "precondition_failed");
				// With what it no longer lists, or an app could add for ever. One that
				// has more, which only SQL can do, may still mark what it has.
				if (added.length && before.size + added.length > MAX_LIST)
					throw new Refused(409, "catalog_full", {
						max: MAX_LIST,
						registered: before.size,
					});
				yield* sql`
					INSERT INTO auth_permission(app, permission)
					SELECT ${app}, unnest(${added}::text[])`;
				yield* sql`
					UPDATE auth_permission SET unlisted_since = NULL
					WHERE app = ${app} AND permission = ANY(${relisted}::text[])`;
				yield* sql`
					UPDATE auth_permission SET unlisted_since = now()
					WHERE app = ${app} AND permission = ANY(${unlisted}::text[])`;
				const now = only(
					yield* sql<App>`
						UPDATE auth_app SET version = version + 1 WHERE app = ${app} RETURNING app, version`,
				);
				yield* audit(sql, `client:${clientId}`, "app.manifest", `app:${app}`, {
					permissions: next,
					...changes,
					version: now.version,
				});
				return { ...now, permissions: next, ...changes };
			}),
		),
});
