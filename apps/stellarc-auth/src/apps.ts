import { randomBytes, timingSafeEqual } from "node:crypto";
import { decodeBasicCredentials } from "better-auth/oauth2";
import { Effect } from "effect";
import { agentStore } from "./agents";
import {
	type Area,
	audience,
	id,
	json,
	permissions,
	Refused,
	requirePlatformOwner,
	type Who,
} from "./area";
import { audit } from "./audit";
import { known, page, precondition } from "./conventions";
import { managed, run, SNAPSHOT, type Sql, transaction } from "./db";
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

/** The App registry: each app's audience, OAuth client and catalog. */
export const area: Area = {
	restore: {
		auth_app: "keep",
		auth_permission: "keep",
		'"oauthClient"': "keep",
		'"oauthResource"': "keep",
		'"oauthClientResource"': "keep",
	},
	grants: {
		// Whose it is, its audience and its client are never changed.
		auth_app:
			"SELECT, INSERT, UPDATE (manifest, version, app_sessions, sign_out)",
		auth_permission: "SELECT, INSERT, UPDATE, DELETE",
		'"oauthClient"': "SELECT, INSERT",
		'"oauthResource"': "SELECT, INSERT",
		'"oauthClientResource"': "SELECT, INSERT",
	},
	events: {
		"app.provision": { says: "An app was added", to: "platform" },
		"app.manifest": {
			says: "An app replaced its list of permissions",
			to: "platform",
		},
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
			method: "PUT",
			path: "/v1/apps/:app/manifest",
			deny: "manage.deny",
			caller: "app",
			async answer({ client, params, body, request }) {
				if (client.app !== params.app)
					throw new Refused(403, "app_client_mismatch");
				if (!client.scopes.includes("apps:register"))
					throw new Refused(403, "apps_register_scope_required");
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value);
/** Redirect URIs are matched exactly, so they are stored as given. */
function redirect(value: unknown): string {
	if (typeof value !== "string" || value.length > 512)
		throw new Refused(400, "invalid_redirect");
	try {
		const url = new URL(value);
		if (url.protocol !== "https:" || url.username || url.password || url.hash)
			throw new Refused(400, "invalid_redirect");
	} catch (error) {
		if (error instanceof Refused) throw error;
		throw new Refused(400, "invalid_redirect");
	}
	return value;
}

const appStore = (
	sql: Sql,
	deps: {
		issuerOrigin: string;
		hashSecret: (clientSecret: string) => Promise<string>;
	},
) => {
	const issuerOrigin = new URL(deps.issuerOrigin).origin;
	/** What a new app is to be, or a refusal. */
	function newApp(body: Record<string, unknown>) {
		const {
			app,
			audience: asked,
			redirects,
		} = known(body, ["app", "audience", "redirects"]);
		if (typeof app !== "string" || !APP_ID.test(app))
			throw new Refused(400, "invalid_app_id");
		const target = audience(asked);
		// Again: a letter that is not ASCII becomes up to twelve characters, and
		// every token has this in it. Of a new app only: one that is registered
		// is still found by what it was registered with.
		if (target.length > 512) throw new Refused(400, "invalid_audience");
		if (new URL(target).origin === issuerOrigin)
			throw new Refused(400, "issuer_audience_refused");
		const list = redirects ?? [];
		if (!Array.isArray(list) || list.length > MAX_REDIRECTS)
			throw new Refused(400, "invalid_redirect");
		return { app, target, redirectUris: list.map(redirect) };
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
		 * record of its refusal. From memory too, so a new one is unknown the
		 * first time, which has the list read again. */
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
					const found = yield* sql`
						SELECT a.app, a.audience, a.client_id, a.manifest, a.version, a.created_at, a.app_sessions, a.sign_out,
							r."accessTokenTtl" AS access_token_seconds
						FROM auth_app a JOIN "oauthResource" r ON r.identifier = a.audience
						WHERE a.app > ${after} ORDER BY a.app LIMIT ${rows}`;
					const { shown, next } = cut(found, (row) => String(row.app));
					return { apps: shown, next };
				}),
				SNAPSHOT,
			),
		audiences: async () =>
			(
				await run(sql<{ audience: string }>`
					SELECT audience FROM auth_app ORDER BY audience`)
			).map((row) => row.audience),
		appForClient: async (clientId: string) => {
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
			const clientId = id();
			const clientSecret = randomBytes(32).toString("base64url");
			// Not in the transaction, which may not wait for it.
			const clientSecretHash = await deps.hashSecret(clientSecret);
			/** The app id that was asked for, once it is known to be one. */
			let wanted = "";
			try {
				return await managed(
					sql,
					Effect.gen(function* () {
						const owner = yield* ownerWithLocks(sql, who);
						const { app, target, redirectUris } = newApp(body);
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
							VALUES (${id()}, ${clientId}, ${clientSecretHash}, ${app}, false, true, true, false,
								${sql.json(["apps:register"])}, ${sql.json(["openid", "profile", "email"])},
								${sql.json(redirectUris)}, ${sql.json(grantTypes)}, ${sql.json(redirectUris.length ? ["code"] : [])},
								'client_secret_basic', 'web', now(), now())`;
						// The provider keys the link by the resource's identifier and the
						// client's clientId, not by row ids.
						yield* sql`
							INSERT INTO "oauthClientResource"(id, "clientId", "resourceId", "createdAt")
							VALUES (${id()}, ${clientId}, ${target}, now())`;
						yield* sql`
							INSERT INTO auth_app(app, audience, client_id) VALUES (${app}, ${target}, ${clientId})`;
						const instance = yield* instanceId(sql);
						yield* audit(sql, `user:${owner}`, "app.provision", `app:${app}`, {
							audience: target,
							client_id: clientId,
							grant_types: grantTypes,
							redirect_uris: redirectUris,
						});
						return {
							app,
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

		/** The app replaces its own permission catalog, identified by its
		 * client id. `ifMatch` is the current version as an ETag (`"<n>"`) or
		 * `*`. Removing a permission that an org ceiling or role still grants
		 * needs it listed in `confirm_removals`; otherwise nothing changes. */
		async registerManifest(
			clientId: string,
			body: unknown,
			ifMatch?: string,
		): Promise<{
			app: string;
			permissions: string[];
			version: number;
			etag: string;
			removed: string[];
		}> {
			if (!isRecord(body)) throw new Refused(400, "invalid_manifest");
			const input = known(body, ["permissions", "confirm_removals"]);
			const next = permissions(input.permissions);
			const confirmations =
				input.confirm_removals === undefined ? [] : input.confirm_removals;
			if (
				!Array.isArray(confirmations) ||
				confirmations.some((c) => typeof c !== "string")
			)
				throw new Refused(400, "invalid_confirm_removals");
			return transaction(
				sql,
				Effect.gen(function* () {
					const [row] = yield* sql`
						SELECT app, version, manifest FROM auth_app WHERE client_id = ${clientId} FOR UPDATE`;
					// Not a registered client.
					if (!row) throw new Refused(403, "app_client_mismatch");
					const app = String(row.app);
					if (next.some((p) => !p.startsWith(`${app}:`)))
						throw new Refused(400, "invalid_permissions");
					const version = Number(row.version);
					const current: unknown =
						(row.manifest as { permissions?: unknown } | null)?.permissions ??
						[];
					if (
						!Array.isArray(current) ||
						current.some((p) => typeof p !== "string")
					)
						throw new Error("Stored manifest is not a permission list");
					precondition({ match: ifMatch }).compare(`"${version}"`);
					const removed = (current as string[]).filter(
						(p) => !next.includes(p),
					);
					if (removed.length) {
						const granted = yield* sql`
							SELECT permission FROM (
								SELECT permission FROM auth_org_ceiling WHERE permission = ANY(${removed}::text[])
								UNION
								SELECT permission FROM auth_role_grant WHERE permission = ANY(${removed}::text[])
							) still_granted`;
						const unconfirmed = granted
							.map((g) => String(g.permission))
							.filter((p) => !(confirmations as string[]).includes(p))
							.sort();
						if (unconfirmed.length)
							throw new Refused(409, "removal_unconfirmed", {
								permissions: unconfirmed,
							});
					}
					yield* sql`DELETE FROM auth_permission WHERE app = ${app}`;
					for (const permission of next)
						yield* sql`INSERT INTO auth_permission(app, permission) VALUES (${app}, ${permission})`;
					yield* sql`
						UPDATE auth_app SET manifest = ${sql.json({ permissions: next })}, version = version + 1
						WHERE app = ${app}`;
					yield* audit(
						sql,
						`client:${clientId}`,
						"app.manifest",
						`app:${app}`,
						{
							permissions: next,
							removed,
							version: version + 1,
						},
					);
					return {
						app,
						permissions: next,
						version: version + 1,
						etag: `"${version + 1}"`,
						removed,
					};
				}),
			);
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
	...orgStore(sql, deps),
	...roleStore(sql),
	...memberStore(sql),
	...agentStore(sql, deps),
});
