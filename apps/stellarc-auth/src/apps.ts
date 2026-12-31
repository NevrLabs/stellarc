import { randomBytes, timingSafeEqual } from "node:crypto";
import { decodeBasicCredentials } from "better-auth/oauth2";
import { Effect } from "effect";
import type { Statement } from "effect/sql";
import { agentStore } from "./agents";
import {
	type Area,
	audience,
	displayName,
	id,
	json,
	Refused,
	requirePlatformOwner,
	typedReason,
	unready,
	type Who,
} from "./area";
import { audit } from "./audit";
import { catalogStore } from "./catalog";
import { known, page, parameters } from "./conventions";
import { managed, run, SNAPSHOT, type Sql } from "./db";
import { instanceId } from "./instance";
import { memberStore } from "./members";
import { orgStore, ownerWithLocks } from "./orgs";
import { platformStore } from "./platform";
import { roleStore } from "./roles";
import { DEFAULTS, settingsStore } from "./settings";

/** App ids the issuer keeps for itself. They can never be provisioned. */
export const RESERVED_APPS = ["auth", "platform", "system"] as const;
const APP_ID = /^(?!(?:auth|platform|system)$)[a-z][a-z0-9-]{0,62}$/;
const MAX_REDIRECTS = 16;
/** What the answer to a sign-in adds to the address (RFC 6749, RFC 9207). One that has
 * it already would make two of it. */
const ANSWERS = [
	"code",
	"state",
	"iss",
	"error",
	"error_description",
	"error_uri",
];

/** The body of the trigger that keeps an app's id and audience, and says who switched it
 * off whenever it is, as the last step that touched it has it. A step that changes one
 * changes the other. */
const appFixedBody = `
BEGIN
	IF NEW.app <> OLD.app OR NEW.audience <> OLD.audience THEN
		RAISE EXCEPTION 'app % keeps its id and its audience', OLD.app USING ERRCODE = 'restrict_violation';
	END IF;
	IF (NEW.off_at IS NULL) <> (NEW.off_by IS NULL)
		OR (NEW.off_at IS DISTINCT FROM OLD.off_at) <> (NEW.off_by IS DISTINCT FROM OLD.off_by) THEN
		RAISE EXCEPTION 'app %: off_at and off_by change together', OLD.app USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END `;

/** The App registry: each app's audience and OAuth client, and whether it is on. */
export const area: Area = {
	restore: {
		auth_app: "keep",
		'"oauthClient"': "keep",
		'"oauthResource"': "keep",
		'"oauthClientResource"': "keep",
	},
	grants: {
		// Its id and its audience are never changed: `auth_app_fixed` holds that too.
		auth_app:
			"SELECT, INSERT (app, audience, client_id, name), UPDATE (version, app_sessions, sign_out, client_id, name, off_at, off_by, off_reason)",
		// Never its secret: a new secret is a new client.
		'"oauthClient"':
			'SELECT, INSERT, UPDATE (disabled, "redirectUris", "updatedAt")',
		'"oauthResource"': "SELECT, INSERT",
		'"oauthClientResource"': "SELECT, INSERT",
	},
	events: {
		"app.provision": { says: "An app was added", to: "platform" },
		"app.change": {
			says: "An app was given another name, or other addresses that sign-in returns to",
			to: "platform",
		},
		"app.client_replace": {
			says: "An app was given a new client and secret, and the old ones ended",
			to: "platform",
		},
		"app.off": { says: "An app was switched off", to: "platform" },
		"app.on": { says: "An app was switched on again", to: "platform" },
	},
	// pg_trigger.tgtype 19 = row (1) + before (2) + update (16), no WHEN or column filter.
	async assertReady(sql) {
		const [apps] = await run(sql`
			SELECT EXISTS (
				SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
				WHERE t.tgrelid = to_regclass('auth_app') AND t.tgname = 'auth_app_fixed'
					AND t.tgenabled = 'A' AND t.tgfoid = to_regprocedure('auth_app_fixed()')
					AND t.tgtype = 19 AND t.tgattr = ''::int2vector AND t.tgqual IS NULL
					AND p.prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql') AND p.prosrc = ${appFixedBody}
			) AS ready`);
		if (!apps?.ready) throw unready("app");
	},
	routes: ({ apps }) => [
		{
			method: "POST",
			path: "/v1/apps",
			deny: "manage.deny",
			caller: "person",
			answer: async ({ who, body }) =>
				json(await apps.provisionApp(who, await body()), 201),
		},
		{
			method: "GET",
			path: "/v1/apps",
			deny: "manage.deny",
			caller: "person",
			answer: async ({ who, query }) => json(await apps.listApps(who, query)),
		},
		{
			method: "GET",
			path: "/v1/apps/:app",
			deny: "manage.deny",
			caller: "person",
			answer: async ({ who, params, query }) =>
				json(await apps.getApp(who, params.app, query)),
		},
		{
			method: "PATCH",
			path: "/v1/apps/:app",
			deny: "manage.deny",
			caller: "person",
			answer: async ({ who, params, body }) =>
				json(await apps.changeApp(who, params.app, await body())),
		},
		{
			method: "POST",
			path: "/v1/apps/:app/client",
			deny: "manage.deny",
			caller: "person",
			answer: async ({ who, params, body }) =>
				json(await apps.newClient(who, params.app, await body()), 201),
		},
		{
			method: "POST",
			path: "/v1/apps/:app/off",
			deny: "manage.deny",
			caller: "person",
			answer: async ({ who, params, body }) =>
				json(await apps.switchOff(who, params.app, await body())),
		},
		{
			method: "POST",
			path: "/v1/apps/:app/on",
			deny: "manage.deny",
			caller: "person",
			answer: async ({ who, params }) =>
				json(await apps.switchOn(who, params.app)),
		},
	],
};

/** Without the dot that a full name may end with: it is the same host. */
const hostOf = (url: URL) => url.hostname.replace(/\.$/, "");
/** What an address may be written with: what can be seen in ASCII, but no `#`. A URL
 * parser drops a line break or an empty fragment, and what it checked would not be what
 * is stored. */
const WRITTEN = /^[!"$-~]{1,512}$/;
/** Where a sign-in may return to, or a refusal. Redirect URIs are matched exactly, so
 * they are stored as given. */
function redirect(value: unknown, issuerHost: string): string {
	const url =
		typeof value === "string" && WRITTEN.test(value) ? URL.parse(value) : null;
	if (
		url?.protocol !== "https:" ||
		url.username ||
		url.password ||
		hostOf(url) === issuerHost ||
		ANSWERS.some((name) => url.searchParams.has(name))
	)
		throw new Refused(400, "invalid_redirect");
	return String(value);
}
/** The same for a list of them, each once. */
function redirects(value: unknown, issuerHost: string): string[] {
	if (!Array.isArray(value) || value.length > MAX_REDIRECTS)
		throw new Refused(400, "invalid_redirect");
	return [...new Set(value.map((one) => redirect(one, issuerHost)))];
}

type Registered = {
	app: string;
	name: string;
	audience: string;
	client_id: string;
	redirects: string[];
	grants: string[] | null;
	off_at: Date | null;
	off_by: string | null;
	off_reason: string | null;
	app_sessions: boolean;
	sign_out: string;
	access_token_seconds: number;
	version: number;
	created_at: Date;
};
/** Apps as a platform owner sees them. Never a secret, nor the hash of one. */
const appsWhere = (sql: Sql, which: Statement.Fragment) =>
	Effect.map(
		sql<Registered>`
			SELECT a.app, coalesce(a.name, a.app) AS name, a.audience, a.client_id, c."redirectUris" AS redirects,
				c."grantTypes" AS grants, a.off_at, a.off_by, a.off_reason, a.app_sessions, a.sign_out,
				r."accessTokenTtl" AS access_token_seconds, a.version, a.created_at
			FROM auth_app a JOIN "oauthClient" c ON c."clientId" = a.client_id
				JOIN "oauthResource" r ON r.identifier = a.audience
			WHERE ${which}`,
		(rows) =>
			rows.map(
				({ app, name, grants, off_at, off_by, off_reason, ...rest }) => ({
					app,
					name,
					// Fixed when it was added: people sign in to a web app, a service only asks.
					type: grants?.includes("authorization_code") ? "web" : "service",
					off: off_at && { at: off_at, by: off_by, reason: off_reason },
					...rest,
				}),
			),
	);
const appNamed = Effect.fnUntraced(function* (sql: Sql, app: string) {
	const [found] = yield* appsWhere(sql, sql`a.app = ${app}`);
	if (!found) throw new Refused(404, "unknown_app");
	return found;
});
/** One change to an app at a time. Read it after this. Opening an app session does not
 * wait for it, only for whoever replaces the client. */
const lockApp = (sql: Sql, app: string) =>
	sql`SELECT 1 FROM auth_app WHERE app = ${app} FOR NO KEY UPDATE`;

/** Gives an app another client, a copy of the one it has, and ends that one, in the
 * caller's transaction: whether they may, and the audit row, are the caller's. `made` has
 * an id and a secret that nobody had before. `current` is what the caller takes for the
 * app's client, so that asking twice replaces once. Every route of an app finds it by
 * its client's id, so each token of the old one is refused from the commit on. App
 * sessions go along (`auth_app_session_client_id_fkey`), and need the new secret. An app
 * that is off stays off. */
export const replaceClient = Effect.fnUntraced(function* (
	sql: Sql,
	app: string,
	current: string,
	made: { clientId: string; secretHash: string },
) {
	const [row] = yield* sql<{
		client_id: string;
		audience: string;
		off: boolean;
	}>`
		SELECT client_id, audience, off_at IS NOT NULL AS off FROM auth_app WHERE app = ${app} FOR UPDATE`;
	if (!row) throw new Refused(404, "unknown_app");
	if (row.client_id !== current) throw new Refused(412, "client_changed");
	const own = {
		id: id(),
		clientId: made.clientId,
		clientSecret: made.secretHash,
		disabled: row.off,
	};
	// Every other column as it is, one that a later step adds too.
	yield* sql`
		INSERT INTO "oauthClient"
		SELECT (jsonb_populate_record(c, ${sql.json(own)}::jsonb || jsonb_build_object('createdAt', now(), 'updatedAt', now()))).*
		FROM "oauthClient" c WHERE c."clientId" = ${current}`;
	yield* sql`
		INSERT INTO "oauthClientResource"(id, "clientId", "resourceId", "createdAt")
		VALUES (${id()}, ${made.clientId}, ${row.audience}, now())`;
	// That cascades to every app session of the app in one statement: more than the
	// usual 3 s for a busy app, and cut off, the old client would stay valid.
	yield* sql`SET LOCAL statement_timeout = '30s'`;
	yield* sql`UPDATE auth_app SET client_id = ${made.clientId} WHERE app = ${app}`;
	yield* sql`UPDATE "oauthClient" SET disabled = true, "updatedAt" = now() WHERE "clientId" = ${current}`;
});

const appStore = (
	sql: Sql,
	deps: {
		issuerOrigin: string;
		hashSecret: (clientSecret: string) => Promise<string>;
	},
) => {
	const issuer = new URL(deps.issuerOrigin);
	const issuerHost = hostOf(issuer);
	/** A client's id, its secret, and what is stored of that. Before a transaction, which
	 * may not wait for the hash. */
	const drawClient = async () => {
		const clientSecret = randomBytes(32).toString("base64url");
		return {
			clientId: id(),
			clientSecret,
			secretHash: await deps.hashSecret(clientSecret),
		};
	};
	/** What a new app is to be, or a refusal. */
	function newApp(body: Record<string, unknown>) {
		const {
			app,
			audience: asked,
			name,
			redirects: list,
		} = known(body, ["app", "audience", "name", "redirects"]);
		if (typeof app !== "string" || !APP_ID.test(app))
			throw new Refused(400, "invalid_app_id");
		const target = audience(asked);
		// Again: a letter that is not ASCII becomes up to twelve characters, and
		// every token has this in it. Of a new app only: one that is registered
		// is still found by what it was registered with.
		if (target.length > 512) throw new Refused(400, "invalid_audience");
		if (new URL(target).origin === issuer.origin)
			throw new Refused(400, "issuer_audience_refused");
		return {
			app,
			target,
			name: name === undefined ? null : displayName(name),
			redirectUris: redirects(list ?? [], issuerHost),
		};
	}
	/** Each app's stored secret hash, by client id, as last read. */
	let secrets = new Map<string, string>();
	let secretsReadAt = 0;
	let secretsStale = true;
	let secretsReading: Promise<void> | undefined;
	const readClientSecrets = () => {
		// One at a time, or slow ones pile up on the connections Apps need.
		secretsReading ??= readSecrets().finally(() => {
			secretsReading = undefined;
		});
		return secretsReading;
	};
	const readSecrets = async () => {
		secretsReadAt = Date.now();
		secretsStale = true;
		const found = await run(sql<{ clientId: string; clientSecret: string }>`
			SELECT c."clientId", c."clientSecret" FROM auth_app a
			JOIN "oauthClient" c ON c."clientId" = a.client_id
			WHERE c.disabled IS NOT TRUE AND c."clientSecret" IS NOT NULL`);
		secrets = new Map(found.map((row) => [row.clientId, row.clientSecret]));
		secretsStale = false;
	};
	/** Reads them again behind whoever asks now, unless that was just done. */
	const refresh = (enough: number) => {
		if (Date.now() - secretsReadAt >= enough)
			void readClientSecrets().catch(() => {});
	};
	return {
		readClientSecrets,
		/** The app's client whose secret this `Authorization: Basic` holds. It
		 * decides whose place a request takes and nothing else: Better Auth
		 * authenticates the client. Answered from memory, so that a flood of wrong
		 * secrets costs one read a second and none of them waits for it. So a new
		 * secret is known from the second or third try with it, and the first ones
		 * are a stranger's; one that has ended is forgotten within a minute, or the
		 * first time it is used after that. */
		async clientWithSecret(header: string | null) {
			let sent: ReturnType<typeof decodeBasicCredentials>;
			try {
				sent = decodeBasicCredentials(header ?? "");
			} catch {
				return undefined;
			}
			const hash = Buffer.from(await deps.hashSecret(sent.clientSecret));
			const stored = Buffer.from(secrets.get(sent.clientId) ?? "");
			const right =
				stored.length === hash.length && timingSafeEqual(stored, hash);
			refresh(right && !secretsStale ? 60_000 : 1000);
			return right ? sent.clientId : undefined;
		},
		/** The app's client that a token request names, whoever sent it, for the
		 * record of its refusal. From memory too, so a new one is unknown until
		 * the list has been read again, which this asks for once a second at most. */
		registeredClient(header: string | null, form: string) {
			let named = new URLSearchParams(form).get("client_id") ?? "";
			try {
				named = decodeBasicCredentials(header ?? "").clientId;
			} catch {}
			if (secrets.has(named)) return named;
			refresh(1000);
			return undefined;
		},
		/** Platform owner only. One page of the apps, by app id. */
		listApps: (who: Who, query: URLSearchParams) =>
			managed(
				sql,
				Effect.gen(function* () {
					yield* requirePlatformOwner(sql, who);
					const { after, rows, cut } = page(query);
					const found = yield* appsWhere(
						sql,
						sql`a.app > ${after} ORDER BY a.app LIMIT ${rows}`,
					);
					const { shown, next } = cut(found, (row) => row.app);
					return { apps: shown, next };
				}),
				SNAPSHOT,
			),

		/** Platform owner only. */
		getApp: (who: Who, app: string, query: URLSearchParams) =>
			managed(
				sql,
				Effect.gen(function* () {
					yield* requirePlatformOwner(sql, who);
					parameters(query, []);
					return yield* appNamed(sql, app);
				}),
				SNAPSHOT,
			),

		/** Platform owner only. Its name, and where sign-in returns to: only what is
		 * given, from the next sign-in on. A web app stays one, and a service a service. */
		changeApp: (who: Who, app: string, body: Record<string, unknown>) =>
			managed(
				sql,
				Effect.gen(function* () {
					const owner = yield* ownerWithLocks(sql, who);
					const asked = known(body, ["name", "redirects"]);
					const name =
						asked.name === undefined ? undefined : displayName(asked.name);
					const list =
						asked.redirects === undefined
							? undefined
							: redirects(asked.redirects, issuerHost);
					yield* lockApp(sql, app);
					const before = yield* appNamed(sql, app);
					if (list && before.type !== "web")
						throw new Refused(409, "not_a_web_app");
					if (list && !list.length) throw new Refused(409, "redirect_required");
					const renamed = name !== undefined && name !== before.name;
					const moved =
						list && JSON.stringify(list) !== JSON.stringify(before.redirects);
					if (!renamed && !moved) return before;
					if (renamed)
						yield* sql`UPDATE auth_app SET name = ${name} WHERE app = ${app}`;
					if (moved)
						yield* sql`
							UPDATE "oauthClient" SET "redirectUris" = ${sql.json(list)}, "updatedAt" = now()
							WHERE "clientId" = ${before.client_id}`;
					const now = yield* appNamed(sql, app);
					yield* audit(sql, `user:${owner}`, "app.change", `app:${app}`, {
						// Neither name: somebody typed them.
						renamed,
						...(moved && {
							redirect_uris: list,
							previous: { redirect_uris: before.redirects },
						}),
					});
					return now;
				}),
			),

		/** Platform owner only. A new client id and secret, and the end of the old ones.
		 * The secret is returned here and never again. */
		async newClient(who: Who, app: string, body: Record<string, unknown>) {
			const made = await drawClient();
			return managed(
				sql,
				Effect.gen(function* () {
					const owner = yield* ownerWithLocks(sql, who);
					const { client_id: current } = known(body, ["client_id"]);
					if (typeof current !== "string")
						throw new Refused(400, "invalid_client_id");
					yield* replaceClient(sql, app, current, made);
					yield* audit(
						sql,
						`user:${owner}`,
						"app.client_replace",
						`app:${app}`,
						{ old: current, new: made.clientId },
					);
					return {
						app,
						client_id: made.clientId,
						client_secret: made.clientSecret,
					};
				}),
			);
		},

		/** Platform owner only. From the commit on the app gets no token and no answer,
		 * whatever it holds; it can still sign people out. What it is stays. */
		switchOff: (who: Who, app: string, body: Record<string, unknown>) =>
			managed(
				sql,
				Effect.gen(function* () {
					const owner = yield* ownerWithLocks(sql, who);
					const { reason } = known(body, ["reason"]);
					const typed = reason === undefined ? null : typedReason(reason);
					// Two who switch off the last two at once: the second counts after the first.
					yield* sql`SELECT pg_advisory_xact_lock(hashtextextended('stellarc-auth:sign-in-apps', 0))`;
					yield* lockApp(sql, app);
					if ((yield* appNamed(sql, app)).off)
						throw new Refused(409, "already_off");
					// Signing in here starts at an app. Without one nobody could switch it on.
					const [signIn] = yield* sql<{ here: boolean; elsewhere: boolean }>`
						SELECT coalesce(bool_or(a.app = ${app}), false) AS here, coalesce(bool_or(a.app <> ${app}), false) AS elsewhere
						FROM auth_app a JOIN "oauthClient" c ON c."clientId" = a.client_id
						WHERE a.off_at IS NULL AND c.disabled IS NOT TRUE AND jsonb_array_length(c."redirectUris") > 0`;
					if (signIn.here && !signIn.elsewhere)
						throw new Refused(409, "last_sign_in_app");
					yield* sql`
						UPDATE auth_app SET off_at = now(), off_by = ${owner}, off_reason = ${typed} WHERE app = ${app}`;
					const now = yield* appNamed(sql, app);
					yield* sql`
						UPDATE "oauthClient" SET disabled = true, "updatedAt" = now() WHERE "clientId" = ${now.client_id}`;
					yield* audit(sql, `user:${owner}`, "app.off", `app:${app}`, {
						...(typed !== null && { private: { reason: typed } }),
					});
					return now;
				}),
			),

		/** Platform owner only. As it was: the same secret, keys and settings. */
		switchOn: (who: Who, app: string) =>
			managed(
				sql,
				Effect.gen(function* () {
					const owner = yield* ownerWithLocks(sql, who);
					yield* lockApp(sql, app);
					const { off } = yield* appNamed(sql, app);
					if (!off) throw new Refused(409, "already_on");
					yield* sql`
						UPDATE auth_app SET off_at = NULL, off_by = NULL, off_reason = NULL WHERE app = ${app}`;
					const now = yield* appNamed(sql, app);
					yield* sql`
						UPDATE "oauthClient" SET disabled = false, "updatedAt" = now() WHERE "clientId" = ${now.client_id}`;
					yield* audit(sql, `user:${owner}`, "app.on", `app:${app}`, {
						previous: { off_at: off.at, off_by: off.by },
					});
					return now;
				}),
			),
		audiences: async () =>
			(
				await run(sql<{ audience: string }>`
					SELECT audience FROM auth_app ORDER BY audience`)
			).map((row) => row.audience),
		appForClient: async (clientId: string) => {
			// Also of one that is off: `callingApp` says so, but not to who signs people out.
			const [row] = await run(sql`
				SELECT app, audience FROM auth_app WHERE client_id = ${clientId}`);
			return row
				? { app: String(row.app), audience: String(row.audience) }
				: null;
		},

		/** Platform owner only. One transaction inserts the audience, the
		 * confidential client, their link, the registry row and the audit row.
		 * The client secret is returned here and never again. */
		async provisionApp(who: Who, body: Record<string, unknown>) {
			const { clientId, clientSecret, secretHash } = await drawClient();
			/** The app id that was asked for, once it is known to be one. */
			let wanted = "";
			try {
				return await managed(
					sql,
					Effect.gen(function* () {
						const owner = yield* ownerWithLocks(sql, who);
						const { app, target, name, redirectUris } = newApp(body);
						wanted = app;
						const grantTypes = redirectUris.length
							? ["client_credentials", "authorization_code"]
							: ["client_credentials"];
						yield* sql`
							INSERT INTO "oauthResource"(id, identifier, name, "accessTokenTtl", "dpopBoundAccessTokensRequired", disabled, "policyVersion", "createdAt", "updatedAt")
							VALUES (${id()}, ${target}, ${app}, ${DEFAULTS.accessToken}, false, false, 1, now(), now())`;
						// First-party apps: provisioned by the platform owner only,
						// so a signed-in member is not asked to consent to each one.
						yield* sql`
							INSERT INTO "oauthClient"(id, "clientId", "clientSecret", name, disabled, "skipConsent", "requirePKCE", "dpopBoundAccessTokens",
								"clientCredentialsScopes", scopes, "redirectUris", "grantTypes", "responseTypes",
								"tokenEndpointAuthMethod", "applicationType", "createdAt", "updatedAt")
							VALUES (${id()}, ${clientId}, ${secretHash}, ${app}, false, true, true, false,
								${sql.json(["apps:register"])}, ${sql.json(["openid", "profile", "email"])},
								${sql.json(redirectUris)}, ${sql.json(grantTypes)}, ${sql.json(redirectUris.length ? ["code"] : [])},
								'client_secret_basic', 'web', now(), now())`;
						// The provider keys the link by the resource's identifier and the
						// client's clientId, not by row ids.
						yield* sql`
							INSERT INTO "oauthClientResource"(id, "clientId", "resourceId", "createdAt")
							VALUES (${id()}, ${clientId}, ${target}, now())`;
						yield* sql`
							INSERT INTO auth_app(app, audience, client_id, name) VALUES (${app}, ${target}, ${clientId}, ${name})`;
						const instance = yield* instanceId(sql);
						yield* audit(sql, `user:${owner}`, "app.provision", `app:${app}`, {
							audience: target,
							client_id: clientId,
							grant_types: grantTypes,
							redirect_uris: redirectUris,
						});
						return {
							app,
							name: name ?? app,
							audience: target,
							client_id: clientId,
							client_secret: clientSecret,
							instance,
						};
					}),
				);
			} catch (error) {
				if ((error as { code?: string }).code !== "23505") throw error;
				// The transaction is gone; whichever key is now taken names the clash.
				const [same] = await managed(
					sql,
					sql`SELECT 1 FROM auth_app WHERE app = ${wanted}`,
				);
				throw new Refused(409, same ? "app_exists" : "audience_taken");
			}
		},
	};
};

/** The store calls the checks and the routes above share. A new area keeps its
 * own beside its routes, as app sessions do. */
export const authApps = (
	sql: Sql,
	deps: {
		issuerOrigin: string;
		hashSecret: (clientSecret: string) => Promise<string>;
		/** Test seam: runs between the two reads of effectivePermissions. */
		afterMembershipRead?: () => Promise<void>;
	},
) => ({
	...platformStore(sql),
	...settingsStore(sql),
	...appStore(sql, deps),
	...catalogStore(sql),
	...orgStore(sql, deps),
	...roleStore(sql),
	...memberStore(sql),
	...agentStore(sql, deps),
});
