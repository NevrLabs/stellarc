import { randomBytes } from "node:crypto";
import type { Sql, TransactionSql } from "postgres";
import { z } from "zod";

/** A refusal with its HTTP status. Thrown inside a transaction, it rolls the
 * transaction back, so a refused change leaves nothing behind. */
export class Refused extends Error {
	constructor(
		readonly status: number,
		readonly reason: string,
		readonly detail?: Record<string, unknown>,
	) {
		super(reason);
	}
}

/** App ids the issuer keeps for itself. They can never be provisioned. */
export const RESERVED_APPS = ["auth", "platform", "system"] as const;
const APP_ID = /^(?!(?:auth|platform|system)$)[a-z][a-z0-9-]{0,62}$/;
/** `<app>:<resource>:<action>`. The app prefix must equal the app id. */
const PERMISSION =
	/^[a-z][a-z0-9-]{0,62}:[a-z][a-z0-9-]{0,62}:[a-z][a-z0-9-]{0,62}$/;
const ROLE = /^[a-z][a-z0-9_-]{0,63}$/;
/** An agent's name within its org. Never email-shaped, so it can never be a
 * sign-in; never the agent's id, which is `agent_<32 hex>`. */
const AGENT_NAME = /^[a-z][a-z0-9-]{0,62}$/;
export const ORG = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_LIST = 256;
const MAX_REDIRECTS = 16;
/** Lifetimes in seconds, until a platform owner sets others. */
export const DEFAULTS = { session: 8 * 60 * 60, accessToken: 300 } as const;
/** The longest an app's user tokens may be set to last. */
export const MAX_ACCESS_TOKEN_SECONDS = 3600;
const DAY = 24 * 60 * 60;
/** A whole number of seconds in range, or a refusal naming the field. */
function seconds(
	from: Record<string, unknown>,
	field: string,
	min: number,
	max: number,
) {
	const value = from[field];
	if (!Number.isInteger(value) || Number(value) < min || Number(value) > max)
		throw new Refused(400, "invalid_settings", { field, min, max });
	return Number(value);
}
/** The settings as they would be. A name that is not one is refused. */
function merged(
	current: Record<string, unknown>,
	change: Record<string, unknown>,
) {
	for (const field of Object.keys(change))
		if (!Object.hasOwn(current, field))
			throw new Refused(400, "invalid_settings", { field });
	return { ...current, ...change };
}
/** What applies to the whole installation (ADR 0021 §6). `null`: no "Stay
 * signed in" box. */
async function settings(tx: Tx) {
	const [row] = await tx`
		SELECT session_seconds, stay_signed_in_seconds FROM auth_settings`;
	if (!row) throw new Error("No settings row: run the owner migration");
	return {
		session_seconds: Number(row.session_seconds),
		stay_signed_in_seconds:
			row.stay_signed_in_seconds === null
				? null
				: Number(row.stay_signed_in_seconds),
	};
}

export const agentFinalBody = `
BEGIN
	IF OLD.status = 'disabled' THEN
		RAISE EXCEPTION 'agent % is disabled for good', OLD.id USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END `;

export const authSchema = `
CREATE TABLE IF NOT EXISTS auth_app(app text PRIMARY KEY, audience text UNIQUE NOT NULL, client_id text UNIQUE NOT NULL, manifest jsonb, version integer NOT NULL DEFAULT 0 CHECK (version >= 0), created_at timestamptz NOT NULL DEFAULT clock_timestamp());
CREATE TABLE IF NOT EXISTS auth_permission(app text NOT NULL REFERENCES auth_app(app) ON DELETE CASCADE, permission text NOT NULL, PRIMARY KEY (app, permission));
CREATE TABLE IF NOT EXISTS auth_org_ceiling(org_id text NOT NULL, permission text NOT NULL, PRIMARY KEY (org_id, permission));
CREATE TABLE IF NOT EXISTS auth_role_grant(org_id text NOT NULL, role text NOT NULL, permission text NOT NULL, PRIMARY KEY (org_id, role, permission));
CREATE TABLE IF NOT EXISTS auth_platform(one boolean PRIMARY KEY CHECK (one), org_id text UNIQUE NOT NULL);
CREATE TABLE IF NOT EXISTS auth_audit(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, at timestamptz NOT NULL DEFAULT clock_timestamp(), actor text NOT NULL, kind text NOT NULL, subject text NOT NULL, detail jsonb NOT NULL DEFAULT '{}');
CREATE TABLE IF NOT EXISTS auth_agent(id text PRIMARY KEY CHECK (id ~ '^agent_[0-9a-f]{32}$'), org_id text NOT NULL, name text NOT NULL, status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')), created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(), disabled_by text, disabled_at timestamptz, CHECK ((status = 'disabled') = (disabled_by IS NOT NULL AND disabled_at IS NOT NULL)), UNIQUE (org_id, name));
CREATE TABLE IF NOT EXISTS auth_agent_role(agent_id text NOT NULL REFERENCES auth_agent(id), role text NOT NULL CHECK (role ~ '^[a-z][a-z0-9_-]{0,63}$' AND role <> 'owner'), PRIMARY KEY (agent_id, role));
ALTER TABLE auth_agent DROP CONSTRAINT IF EXISTS auth_agent_disabled_paired,
	ADD CONSTRAINT auth_agent_disabled_paired CHECK ((status = 'disabled') = (disabled_by IS NOT NULL) AND (status = 'disabled') = (disabled_at IS NOT NULL));
CREATE OR REPLACE FUNCTION auth_agent_final() RETURNS trigger LANGUAGE plpgsql AS $$${agentFinalBody}$$;
CREATE OR REPLACE TRIGGER auth_agent_final BEFORE UPDATE ON auth_agent FOR EACH ROW EXECUTE FUNCTION auth_agent_final();
ALTER TABLE auth_agent ENABLE ALWAYS TRIGGER auth_agent_final;
ALTER TABLE auth_app ADD COLUMN IF NOT EXISTS app_sessions boolean NOT NULL DEFAULT false,
	ADD COLUMN IF NOT EXISTS sign_out text NOT NULL DEFAULT 'all' CHECK (sign_out IN ('all', 'app'));
CREATE TABLE IF NOT EXISTS auth_settings(one boolean PRIMARY KEY CHECK (one), session_seconds integer NOT NULL DEFAULT ${DEFAULTS.session} CHECK (session_seconds BETWEEN 300 AND 2592000), stay_signed_in_seconds integer CHECK (stay_signed_in_seconds BETWEEN session_seconds AND 7776000));
INSERT INTO auth_settings(one) VALUES (true) ON CONFLICT (one) DO NOTHING;
`;

export type OrgPermissions = { id: string; permissions: string[] };
type Tx = Sql | TransactionSql;
/** An agent identity as answered: no secret, token or credential. */
const agentOut = (row: Record<string, unknown>) => ({
	id: String(row.id),
	org: String(row.org_id),
	name: String(row.name),
	status: String(row.status),
	created_by: String(row.created_by),
	created_at: row.created_at,
	disabled_by: row.disabled_by ?? null,
	disabled_at: row.disabled_at ?? null,
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value);
const id = () => randomBytes(16).toString("hex");
/** The HTML spec's `input type=email` grammar, verbatim: what the sign-in
 * form itself accepts. */
const HTML_EMAIL =
	/^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
/** One sign-in email rule for the owner CLI and the sign-in page: at most
 * 254 bytes, as given (padding is refused, not trimmed), valid both to the
 * browser's form and to Better Auth's own check, lowercased as Better Auth
 * stores and looks it up. Anything else is null. */
export const signInEmail = (value: string) =>
	Buffer.byteLength(value) <= 254 &&
	HTML_EMAIL.test(value) &&
	z.email().safeParse(value).success
		? value.toLowerCase()
		: null;
/** A member's role names, as Better Auth stores them: comma-separated. */
export const roles = (value: unknown) =>
	String(value ?? "")
		.split(",")
		.map((role) => role.trim());

function permissions(value: unknown): string[] {
	if (!Array.isArray(value) || value.length > MAX_LIST)
		throw new Refused(400, "invalid_permissions");
	const out: string[] = [];
	for (const permission of value) {
		if (typeof permission !== "string" || !PERMISSION.test(permission))
			throw new Refused(400, "invalid_permissions");
		out.push(permission);
	}
	return [...new Set(out)].sort();
}
/** One canonical spelling per audience: a whole-origin audience is the bare
 * origin (`https://gateway.test`), anything else is the URL as serialized. */
function audience(value: unknown): string {
	if (typeof value !== "string" || value.length > 512)
		throw new Refused(400, "invalid_audience");
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Refused(400, "invalid_audience");
	}
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.hash ||
		url.search
	)
		throw new Refused(400, "invalid_audience");
	return url.pathname === "/" ? url.origin : url.href;
}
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

/** Held (org, role) pairs → per org: role grants ∩ the app's catalog ∩
 * the org ceiling, in the caller's snapshot. Humans and agents alike. */
async function granted(
	tx: Tx,
	held: string[][],
	target: string,
): Promise<OrgPermissions[]> {
	const rows = await tx`
		WITH held(org, role) AS (
			SELECT * FROM unnest(${held.map(([org]) => org)}::text[], ${held.map(([, role]) => role)}::text[])
		), granted AS (
			SELECT g.org_id AS org, g.permission
			FROM auth_role_grant g
			JOIN held h ON h.org = g.org_id AND h.role = g.role
		)
		SELECT x.org, array_agg(DISTINCT x.permission ORDER BY x.permission) AS permissions
		FROM granted x
		JOIN auth_app a ON a.audience = ${target}
		WHERE x.permission IN (SELECT permission FROM auth_permission WHERE app = a.app)
			AND x.permission IN (SELECT permission FROM auth_org_ceiling WHERE org_id = x.org)
		GROUP BY x.org ORDER BY x.org`;
	return rows.map((row) => ({
		id: String(row.org),
		permissions: row.permissions as string[],
	}));
}

/** Internal reader, not an authorization boundary. Caller must authorize the
 * lookup and pass its own snapshot. */
export async function readActiveAgent(
	tx: TransactionSql,
	org: string,
	agentId: string,
	target: string,
	afterMembershipRead?: () => Promise<void>,
) {
	const [agent] = await tx`
		SELECT status FROM auth_agent WHERE id = ${agentId} AND org_id = ${org}`;
	if (!agent) throw new Refused(404, "unknown_agent");
	if (agent.status !== "active") throw new Refused(403, "agent_disabled");
	const held = (
		await tx`SELECT role FROM auth_agent_role WHERE agent_id = ${agentId} ORDER BY role`
	).map((r) => String(r.role));
	await afterMembershipRead?.();
	const [entry] = await granted(
		tx,
		held.map((role) => [org, role]),
		target,
	);
	return {
		id: agentId,
		org,
		audience: target,
		roles: held,
		permissions: entry?.permissions ?? [],
	};
}

export function authApps(
	sql: Sql,
	deps: {
		issuerOrigin: string;
		hashSecret: (clientSecret: string) => Promise<string>;
		/** Test seam: runs between the two reads of effectivePermissions. */
		afterMembershipRead?: () => Promise<void>;
	},
) {
	const issuerOrigin = new URL(deps.issuerOrigin).origin;

	async function audit(
		tx: TransactionSql,
		actor: string,
		kind: string,
		subject: string,
		detail: Record<string, unknown>,
	) {
		await tx`INSERT INTO auth_audit(actor, kind, subject, detail) VALUES (${actor}, ${kind}, ${subject}, ${tx.json(detail as never)})`;
	}
	/** Platform authority is membership of the pinned org with the `owner`
	 * role, read in the caller's transaction so a revoked owner cannot race a
	 * change through. */
	async function requirePlatformOwner(
		tx: Tx,
		userId: unknown,
	): Promise<string> {
		if (typeof userId !== "string" || !userId)
			throw new Refused(401, "sign_in_required");
		const [row] = await tx`
			SELECT m.role FROM auth_platform p JOIN member m ON m."organizationId" = p.org_id
			WHERE m."userId" = ${userId}`;
		if (!row || !roles(row.role).includes("owner"))
			throw new Refused(403, "platform_owner_required");
		return userId;
	}
	async function existingOrg(tx: Tx, org: unknown) {
		if (typeof org !== "string" || !ORG.test(org))
			throw new Refused(400, "invalid_org");
		const [row] = await tx`SELECT 1 FROM organization WHERE id = ${org}`;
		if (!row) throw new Refused(404, "unknown_org");
		return org;
	}

	return {
		isPlatformOwner: (userId: string) =>
			requirePlatformOwner(sql, userId).then(
				() => true,
				() => false,
			),
		requirePlatformOwner: (userId: unknown) =>
			requirePlatformOwner(sql, userId),

		/** Write-once: the same org again is a no-op, another org is refused.
		 * Owner migration only; the runtime role cannot write the pin. */
		async pinPlatformOrg(org: string) {
			await sql.begin(async (tx) => {
				const orgId = await existingOrg(tx, org);
				const [pinned] = await tx`
					INSERT INTO auth_platform(one, org_id) VALUES (true, ${orgId})
					ON CONFLICT (one) DO NOTHING RETURNING org_id`;
				if (pinned)
					await audit(tx, "owner-migration", "platform.pin", orgId, {});
			});
			const [row] = await sql`SELECT org_id FROM auth_platform`;
			if (row?.org_id !== org) throw new Refused(409, "platform_org_pinned");
		},

		listApps: () => sql`
			SELECT a.app, a.audience, a.client_id, a.manifest, a.version, a.created_at, a.app_sessions, a.sign_out,
				r."accessTokenTtl" AS access_token_seconds
			FROM auth_app a JOIN "oauthResource" r ON r.identifier = a.audience ORDER BY a.app`,
		audiences: async () =>
			(await sql`SELECT audience FROM auth_app ORDER BY audience`).map(
				(row) => row.audience,
			),
		appForClient: async (clientId: string) => {
			const [row] = await sql`
				SELECT app, audience FROM auth_app WHERE client_id = ${clientId}`;
			return row
				? { app: String(row.app), audience: String(row.audience) }
				: null;
		},

		settings: () => settings(sql),

		/** Platform owner only. Changes only what it is given, so a stale form
		 * cannot undo another owner's change. Counts for the next sign-in. */
		setSettings: (actor: unknown, change: Record<string, unknown>) =>
			sql.begin(async (tx) => {
				const owner = await requirePlatformOwner(tx, actor);
				await tx`SELECT 1 FROM auth_settings FOR UPDATE`;
				const previous = await settings(tx);
				const next = merged(previous, change);
				const session = seconds(next, "session_seconds", 300, 30 * DAY);
				const stay =
					next.stay_signed_in_seconds === null
						? null
						: seconds(next, "stay_signed_in_seconds", session, 90 * DAY);
				await tx`UPDATE auth_settings SET session_seconds = ${session}, stay_signed_in_seconds = ${stay}`;
				await audit(tx, owner, "platform.settings", "platform", {
					...next,
					previous,
				});
				return next;
			}),

		/** Platform owner only. Changes only what it is given; counts for the
		 * app's next tokens and app sessions. Turning app sessions off refuses
		 * the ones it holds at once, but still lets people sign out. */
		setAppSettings: (
			actor: unknown,
			app: string,
			change: Record<string, unknown>,
		) =>
			sql.begin(async (tx) => {
				const owner = await requirePlatformOwner(tx, actor);
				// Alone first: a join would keep the lifetime from before the wait.
				await tx`SELECT 1 FROM auth_app WHERE app = ${app} FOR UPDATE`;
				const [row] = await tx`
					SELECT a.audience, a.app_sessions, a.sign_out, r."accessTokenTtl" AS access_token_seconds
					FROM auth_app a JOIN "oauthResource" r ON r.identifier = a.audience
					WHERE a.app = ${app}`;
				if (!row) throw new Refused(404, "unknown_app");
				const { audience, ...previous } = row;
				const next = merged(previous, change);
				const { app_sessions, sign_out } = next;
				if (typeof app_sessions !== "boolean")
					throw new Refused(400, "invalid_settings", { field: "app_sessions" });
				if (sign_out !== "all" && sign_out !== "app")
					throw new Refused(400, "invalid_settings", { field: "sign_out" });
				const lifetime = seconds(
					next,
					"access_token_seconds",
					60,
					MAX_ACCESS_TOKEN_SECONDS,
				);
				await tx`UPDATE auth_app SET app_sessions = ${app_sessions}, sign_out = ${sign_out} WHERE app = ${app}`;
				// The provider reads it from here at every issuance.
				await tx`
					UPDATE "oauthResource" SET "accessTokenTtl" = ${lifetime}, "updatedAt" = now()
					WHERE identifier = ${audience}`;
				await audit(tx, owner, "app.settings", app, { ...next, previous });
				return { app, ...next };
			}),

		/** Platform owner only. One transaction inserts the audience, the
		 * confidential client, their link, the registry row and the audit row.
		 * The client secret is returned here and never again. */
		async provisionApp(
			actor: unknown,
			app: unknown,
			input: { audience?: unknown; redirects?: unknown } = {},
		) {
			if (typeof app !== "string" || !APP_ID.test(app))
				throw new Refused(400, "invalid_app_id");
			const target = audience(input.audience);
			if (new URL(target).origin === issuerOrigin)
				throw new Refused(400, "issuer_audience_refused");
			const list = input.redirects ?? [];
			if (!Array.isArray(list) || list.length > MAX_REDIRECTS)
				throw new Refused(400, "invalid_redirect");
			const redirectUris = list.map(redirect);
			const grantTypes = redirectUris.length
				? ["client_credentials", "authorization_code"]
				: ["client_credentials"];
			const clientId = id();
			const clientSecret = randomBytes(32).toString("base64url");
			const clientSecretHash = await deps.hashSecret(clientSecret);
			try {
				await sql.begin(async (tx) => {
					const owner = await requirePlatformOwner(tx, actor);
					await tx`
						INSERT INTO "oauthResource"(id, identifier, name, "accessTokenTtl", "dpopBoundAccessTokensRequired", disabled, "policyVersion", "createdAt", "updatedAt")
						VALUES (${id()}, ${target}, ${app}, ${DEFAULTS.accessToken}, false, false, 1, now(), now())`;
					// First-party apps: provisioned by the platform owner only,
					// so a signed-in member is not asked to consent to each one.
					await tx`
						INSERT INTO "oauthClient"(id, "clientId", "clientSecret", name, disabled, "skipConsent", "requirePKCE", "dpopBoundAccessTokens",
							"clientCredentialsScopes", scopes, "redirectUris", "grantTypes", "responseTypes",
							"tokenEndpointAuthMethod", "applicationType", "createdAt", "updatedAt")
						VALUES (${id()}, ${clientId}, ${clientSecretHash}, ${app}, false, true, true, false,
							${tx.json(["apps:register"] as never)}, ${tx.json(["openid", "profile", "email"] as never)},
							${tx.json(redirectUris as never)}, ${tx.json(grantTypes as never)}, ${tx.json((redirectUris.length ? ["code"] : []) as never)},
							'client_secret_basic', 'web', now(), now())`;
					// The provider keys the link by the resource's identifier and the
					// client's clientId, not by row ids.
					await tx`
						INSERT INTO "oauthClientResource"(id, "clientId", "resourceId", "createdAt")
						VALUES (${id()}, ${clientId}, ${target}, now())`;
					await tx`
						INSERT INTO auth_app(app, audience, client_id) VALUES (${app}, ${target}, ${clientId})`;
					await audit(tx, owner, "app.provision", app, {
						audience: target,
						client_id: clientId,
						grant_types: grantTypes,
						redirect_uris: redirectUris,
					});
				});
			} catch (error) {
				if ((error as { code?: string }).code !== "23505") throw error;
				// The transaction is gone; whichever key is now taken names the clash.
				const [same] = await sql`SELECT 1 FROM auth_app WHERE app = ${app}`;
				throw new Refused(409, same ? "app_exists" : "audience_taken");
			}
			return {
				app,
				audience: target,
				client_id: clientId,
				client_secret: clientSecret,
			};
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
			const input = isRecord(body) ? body : undefined;
			if (!input) throw new Refused(400, "invalid_manifest");
			const next = permissions(input.permissions);
			const confirmations =
				input.confirm_removals === undefined ? [] : input.confirm_removals;
			if (
				!Array.isArray(confirmations) ||
				confirmations.some((c) => typeof c !== "string")
			)
				throw new Refused(400, "invalid_confirm_removals");
			return sql.begin(async (tx) => {
				const [row] = await tx`
					SELECT app, version, manifest FROM auth_app WHERE client_id = ${clientId} FOR UPDATE`;
				// Not a registered client.
				if (!row) throw new Refused(403, "app_client_mismatch");
				const app = String(row.app);
				if (next.some((p) => !p.startsWith(`${app}:`)))
					throw new Refused(400, "invalid_permissions");
				const version = Number(row.version);
				const current: unknown = row.manifest?.permissions ?? [];
				if (
					!Array.isArray(current) ||
					current.some((p) => typeof p !== "string")
				)
					throw new Error("Stored manifest is not a permission list");
				if (ifMatch === undefined)
					throw new Refused(428, "precondition_required");
				if (ifMatch !== "*" && ifMatch !== `"${version}"`)
					throw new Refused(412, "precondition_failed");
				const removed = (current as string[]).filter((p) => !next.includes(p));
				if (removed.length) {
					const granted = await tx`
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
				await tx`DELETE FROM auth_permission WHERE app = ${app}`;
				for (const permission of next)
					await tx`INSERT INTO auth_permission(app, permission) VALUES (${app}, ${permission})`;
				await tx`
					UPDATE auth_app SET manifest = ${tx.json({ permissions: next } as never)}, version = version + 1
					WHERE app = ${app}`;
				await audit(tx, `client:${clientId}`, "app.manifest", app, {
					permissions: next,
					removed,
					version: version + 1,
				});
				return {
					app,
					permissions: next,
					version: version + 1,
					etag: `"${version + 1}"`,
					removed,
				};
			});
		},

		/** Platform owner only. Replaces the org's ceiling: what the org may
		 * ever be granted. An org with no rows is granted nothing. */
		async setCeiling(actor: unknown, org: unknown, list: unknown) {
			const ceiling = permissions(list);
			return sql.begin(async (tx) => {
				const owner = await requirePlatformOwner(tx, actor);
				const orgId = await existingOrg(tx, org);
				await tx`DELETE FROM auth_org_ceiling WHERE org_id = ${orgId}`;
				for (const permission of ceiling)
					await tx`INSERT INTO auth_org_ceiling(org_id, permission) VALUES (${orgId}, ${permission})`;
				await audit(tx, owner, "org.ceiling", orgId, { permissions: ceiling });
				return { org: orgId, permissions: ceiling };
			});
		},

		/** Platform owner only. Replaces what one role name grants in an org.
		 * Members hold role names in Better Auth's `member.role`. */
		async setRoleGrants(
			actor: unknown,
			org: unknown,
			role: unknown,
			list: unknown,
		) {
			if (typeof role !== "string" || !ROLE.test(role))
				throw new Refused(400, "invalid_role");
			const grants = permissions(list);
			return sql.begin(async (tx) => {
				const owner = await requirePlatformOwner(tx, actor);
				const orgId = await existingOrg(tx, org);
				await tx`DELETE FROM auth_role_grant WHERE org_id = ${orgId} AND role = ${role}`;
				for (const permission of grants)
					await tx`INSERT INTO auth_role_grant(org_id, role, permission) VALUES (${orgId}, ${role}, ${permission})`;
				await audit(tx, owner, "org.role_grants", `${orgId}/${role}`, {
					permissions: grants,
				});
				return { org: orgId, role, permissions: grants };
			});
		},

		/** Per org where the user is a member: the member's role grants ∩ the
		 * app's registered catalog ∩ the org ceiling. An org left with nothing
		 * is omitted, so an org without ceiling rows has no entry at all.
		 * Reads in the caller's transaction when given one, else in its own
		 * repeatable-read snapshot. */
		async effectivePermissions(
			userId: string,
			target: string,
			given?: Tx,
		): Promise<OrgPermissions[]> {
			// Both reads share one snapshot; role names are split by roles(),
			// as everywhere else.
			const read = async (tx: Tx) => {
				const held = (
					await tx`SELECT "organizationId" AS org, role FROM member WHERE "userId" = ${userId}`
				).flatMap((m) => roles(m.role).map((role) => [String(m.org), role]));
				await deps.afterMembershipRead?.();
				return granted(tx, held, target);
			};
			return given
				? read(given)
				: sql.begin("isolation level repeatable read read only", read);
		},

		/** Platform owner only. A new agent identity in an org: no user, no
		 * credential, no membership, so no grant. The name is unique in its
		 * org for good, disabled agents included. */
		async createAgent(actor: unknown, org: unknown, name: unknown) {
			if (typeof name !== "string" || !AGENT_NAME.test(name))
				throw new Refused(400, "invalid_agent_name");
			try {
				return await sql.begin(async (tx) => {
					const owner = await requirePlatformOwner(tx, actor);
					const orgId = await existingOrg(tx, org);
					const [row] = await tx`
						INSERT INTO auth_agent(id, org_id, name, created_by)
						VALUES (${`agent_${id()}`}, ${orgId}, ${name}, ${owner}) RETURNING *`;
					await audit(tx, owner, "agent.create", `agent:${row.id}`, {
						org: orgId,
						name,
					});
					return agentOut(row);
				});
			} catch (error) {
				if ((error as { code?: string }).code !== "23505") throw error;
				throw new Refused(409, "agent_exists");
			}
		},

		/** Platform owner only. The agent in this org, if it is active: an
		 * agent of another org is unknown here, a disabled one is refused. */
		resolveAgent(actor: unknown, org: string, agentId: string) {
			return sql.begin(
				"isolation level repeatable read read only",
				async (tx) => {
					await requirePlatformOwner(tx, actor);
					const [row] = await tx`
						SELECT * FROM auth_agent WHERE id = ${agentId} AND org_id = ${org}`;
					if (!row) throw new Refused(404, "unknown_agent");
					if (row.status !== "active") throw new Refused(403, "agent_disabled");
					return agentOut(row);
				},
			);
		},

		/** Platform owner only. Disabling is final: there is no enable. */
		disableAgent(actor: unknown, org: string, agentId: string) {
			return sql.begin(async (tx) => {
				const owner = await requirePlatformOwner(tx, actor);
				const [row] = await tx`
					UPDATE auth_agent SET status = 'disabled', disabled_by = ${owner}, disabled_at = clock_timestamp()
					WHERE id = ${agentId} AND org_id = ${org} AND status = 'active' RETURNING *`;
				if (!row) {
					const [found] = await tx`
						SELECT 1 FROM auth_agent WHERE id = ${agentId} AND org_id = ${org}`;
					throw found
						? new Refused(409, "agent_disabled")
						: new Refused(404, "unknown_agent");
				}
				await audit(tx, owner, "agent.disable", `agent:${row.id}`, { org });
				return agentOut(row);
			});
		},

		/** Platform owner only. Replaces the agent's role names in its org;
		 * the agent row is locked first, so a change and a disable serialize
		 * and a disabled agent's roles stay as they were. `owner` is a human
		 * role and never an agent's. */
		setAgentRoles(actor: unknown, org: string, agentId: string, list: unknown) {
			if (
				!Array.isArray(list) ||
				list.length > MAX_LIST ||
				list.some(
					(r) => typeof r !== "string" || !ROLE.test(r) || r === "owner",
				)
			)
				throw new Refused(400, "invalid_role");
			const next = [...new Set(list as string[])].sort();
			return sql.begin(async (tx) => {
				const owner = await requirePlatformOwner(tx, actor);
				const [agent] = await tx`
					SELECT status FROM auth_agent WHERE id = ${agentId} AND org_id = ${org} FOR UPDATE`;
				if (!agent) throw new Refused(404, "unknown_agent");
				if (agent.status !== "active") throw new Refused(409, "agent_disabled");
				const previous = (
					await tx`DELETE FROM auth_agent_role WHERE agent_id = ${agentId} RETURNING role`
				)
					.map((r) => String(r.role))
					.sort();
				for (const role of next)
					await tx`INSERT INTO auth_agent_role(agent_id, role) VALUES (${agentId}, ${role})`;
				await audit(tx, owner, "agent.roles", `agent:${agentId}`, {
					org,
					roles: next,
					previous,
				});
				return { id: agentId, org, roles: next };
			});
		},

		/** Platform owner only. What an active agent may do through one app,
		 * right now: its role grants ∩ the app's catalog ∩ the org ceiling.
		 * The owner, the agent's status, its roles and the grants are read in
		 * one repeatable-read snapshot; another org's agent is unknown here
		 * and a disabled one is refused. */
		agentPermissions(
			actor: unknown,
			org: string,
			agentId: string,
			requested: unknown,
		) {
			const target = audience(requested);
			return sql.begin(
				"isolation level repeatable read read only",
				async (tx) => {
					await requirePlatformOwner(tx, actor);
					return readActiveAgent(
						tx,
						org,
						agentId,
						target,
						deps.afterMembershipRead,
					);
				},
			);
		},

		/** A refusal that is itself the event: its own transaction, so it is
		 * committed even though the request is refused. */
		record: (
			kind: string,
			actor: string,
			subject: string,
			detail: Record<string, unknown>,
		) =>
			sql`INSERT INTO auth_audit(actor, kind, subject, detail) VALUES (${actor}, ${kind}, ${subject}, ${sql.json(detail as never)})`,
	};
}
