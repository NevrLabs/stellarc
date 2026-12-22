import {
	createCipheriv,
	createDecipheriv,
	createHash,
	randomBytes,
} from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { TransactionSql } from "postgres";
import {
	Denied,
	type gatewayStore,
} from "../../../packages/core-auth/src/store";
import { type CredentialContext, canonicalJson } from "./openapi-operation";
import type { createToolApprovals } from "./tool-approval";

/**
 * Per-user OAuth upstream connections (S6, Gmail). One agent-owned mailbox per
 * `(principal, provider)`, connected by an operator through a browser consent.
 *
 * - Consent state lives in its own table and is consumed exactly once by a
 *   single `DELETE ... RETURNING`; the callback must come from the operator's
 *   own browser session (checked after the consume, so a foreign session
 *   burns the state and stores nothing).
 * - Tokens are AES-256-GCM sealed to (id, org, principal, provider, key
 *   version) and never leave this module in clear except as the Authorization
 *   header the executor sends.
 * - `identity_version` changes only when the mailbox changes; `secret_version`
 *   is the refresh compare-and-swap. Approvals bind to identity only.
 * - Refresh commits its intent before the token call; a rotation whose commit
 *   is lost leaves the intent stamped, and the reaper clears the secret.
 */

export type GoogleEndpoints = {
	authorize: string;
	token: string;
	jwks: string;
	issuer: string;
};
export type UpstreamConnectionConfig = {
	org: string;
	key: Uint8Array;
	clientId: string;
	clientSecret: string;
	/** Hosted-domain allowlist. Empty means no domain is accepted. */
	hostedDomains: readonly string[];
	redirectUri: string;
	endpoints: GoogleEndpoints;
	/** An intent older than this with no matching secret write is a lost
	 * commit (default 30 s; the bounded token call is 5 s). */
	refreshStaleSeconds?: number;
	timeoutMillis?: number;
};
type Gateway = ReturnType<typeof gatewayStore>;
type Approvals = ReturnType<typeof createToolApprovals>;
type Who = Readonly<{ org: string; subject: string; delegated: boolean }>;

const provider = "gmail" as const;
const integrationId = "gmail";
const keyVersion = 1;
const gmailModify = "https://www.googleapis.com/auth/gmail.modify";
const gmailSend = "https://www.googleapis.com/auth/gmail.send";
const userEmail = "https://www.googleapis.com/auth/userinfo.email";
const requestedScope = `openid email ${gmailModify} ${gmailSend}`;
const requiredGranted = ["openid", userEmail, gmailModify, gmailSend];
const stateShape = /^[A-Za-z0-9_-]{43}$/;
const uuidShape =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hex = (text: string) => createHash("sha256").update(text).digest("hex");
const aadOf = (id: string, org: string, principal: string) =>
	JSON.stringify([id, org, principal, provider, keyVersion]);

export type ConsentRefusal =
	| "invalid_request"
	| "state_invalid"
	| "session_mismatch"
	| "state_expired"
	| "provider_denied"
	| "token_exchange_failed"
	| "id_token_invalid"
	| "hd_mismatch"
	| "scope_missing"
	| "refresh_token_missing"
	| "agent_invalid";

export function upstreamConnections(
	store: Gateway,
	approvals: Approvals | undefined,
	config: UpstreamConnectionConfig,
) {
	if (!(config.key instanceof Uint8Array) || config.key.byteLength !== 32)
		throw new Error("Connection key must be exactly 32 bytes");
	const staleSeconds = config.refreshStaleSeconds ?? 30;
	const timeoutMillis = config.timeoutMillis ?? 5000;
	// A stale-intent threshold at or below the token timeout would reap a slow
	// but healthy refresh mid-flight and permanently drop the rotated token.
	if (!(staleSeconds * 1000 > timeoutMillis))
		throw new Error(
			"refreshStaleSeconds must exceed timeoutMillis so a healthy refresh is never reaped mid-flight",
		);
	const sql = store.sql;
	const keys = createRemoteJWKSet(new URL(config.endpoints.jwks), {
		timeoutDuration: timeoutMillis,
	});

	function seal(aad: string, plaintext: string): string {
		const iv = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", config.key, iv);
		cipher.setAAD(Buffer.from(aad, "utf8"));
		const ct = Buffer.concat([
			cipher.update(plaintext, "utf8"),
			cipher.final(),
		]);
		return JSON.stringify({
			v: 1,
			alg: "aes-256-gcm",
			iv: iv.toString("base64"),
			tag: cipher.getAuthTag().toString("base64"),
			ct: ct.toString("base64"),
		});
	}
	function open(aad: string, envelope: string): string {
		try {
			const parsed = JSON.parse(envelope) as {
				v?: number;
				alg?: string;
				iv: string;
				tag: string;
				ct: string;
			};
			if (parsed.v !== 1 || parsed.alg !== "aes-256-gcm")
				throw new Error("envelope");
			const decipher = createDecipheriv(
				"aes-256-gcm",
				config.key,
				Buffer.from(parsed.iv, "base64"),
			);
			decipher.setAAD(Buffer.from(aad, "utf8"));
			decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
			return Buffer.concat([
				decipher.update(Buffer.from(parsed.ct, "base64")),
				decipher.final(),
			]).toString("utf8");
		} catch {
			throw new Denied(500, "integrity_failure");
		}
	}

	const audited = (
		tx: TransactionSql,
		org: string,
		kind: string,
		actor: string,
		subject: string,
		extra: Record<string, string>,
	) =>
		store.audit(tx, org, kind, actor, subject, crypto.randomUUID(), "", extra);

	// ---- token endpoint (loopback fixture or Google; bounded, no redirects) ----
	async function tokenCall(
		form: Record<string, string>,
	): Promise<{ status: number; json: Record<string, unknown> } | undefined> {
		try {
			const response = await fetch(config.endpoints.token, {
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					accept: "application/json",
				},
				body: new URLSearchParams({
					...form,
					client_id: config.clientId,
					client_secret: config.clientSecret,
				}).toString(),
				redirect: "error",
				credentials: "omit",
				referrerPolicy: "no-referrer",
				signal: AbortSignal.timeout(timeoutMillis),
			});
			const text = await response.text();
			if (text.length > 65536) return undefined;
			const json = JSON.parse(text) as unknown;
			if (!json || typeof json !== "object" || Array.isArray(json))
				return undefined;
			return { status: response.status, json: json as Record<string, unknown> };
		} catch {
			return undefined;
		}
	}

	// ---- consent --------------------------------------------------------------
	async function start(
		operator: { id: string; org: string },
		agentId: string,
	): Promise<string> {
		if (typeof agentId !== "string" || agentId.length > 128)
			throw new Denied(404, "not_found");
		const [agent] =
			await sql`SELECT id FROM gw_principal WHERE id=${agentId} AND org=${operator.org} AND kind='agent' AND enabled=true`;
		// One answer for an unknown, foreign or non-agent target.
		if (!agent || operator.org !== config.org)
			throw new Denied(404, "not_found");
		const state = randomBytes(32).toString("base64url");
		const verifier = randomBytes(32).toString("base64url");
		const challenge = createHash("sha256").update(verifier).digest("base64url");
		const stateHash = hex(state);
		await store.transaction(async (tx) => {
			await tx`DELETE FROM gw_connection_consent WHERE expires_at<clock_timestamp()`;
			await tx`INSERT INTO gw_connection_consent(state_hash,org,operator_id,agent_principal_id,provider,pkce_verifier_cipher,expires_at) VALUES (${stateHash},${operator.org},${operator.id},${agentId},${provider},${seal(stateHash, verifier)},clock_timestamp()+interval '10 minutes')`;
			await audited(
				tx,
				operator.org,
				"connection.consent_start",
				operator.id,
				agentId,
				{ provider },
			);
		});
		const url = new URL(config.endpoints.authorize);
		for (const [k, v] of Object.entries({
			response_type: "code",
			client_id: config.clientId,
			redirect_uri: config.redirectUri,
			scope: requestedScope,
			state,
			code_challenge: challenge,
			code_challenge_method: "S256",
			access_type: "offline",
			prompt: "consent",
		}))
			url.searchParams.set(k, v);
		return url.toString();
	}

	const refuse = async (
		operator: { id: string; org: string },
		reason: ConsentRefusal,
	): Promise<"refused"> => {
		// Already refused; a failing audit must not turn it into a 5xx.
		await store
			.transaction((tx) =>
				audited(
					tx,
					operator.org,
					"connection.consent_refused",
					operator.id,
					operator.id,
					{ provider, reason },
				),
			)
			.catch(() => {});
		return "refused";
	};

	async function callback(
		operator: { id: string; org: string },
		params: URLSearchParams,
	): Promise<"connected" | "refused"> {
		const state = params.get("state") ?? "";
		if (!stateShape.test(state)) return refuse(operator, "invalid_request");
		const stateHash = hex(state);
		// The single consume. Whoever presents the state burns it, whatever
		// happens next; a replay finds no row.
		const [consent] =
			await sql`DELETE FROM gw_connection_consent WHERE state_hash=${stateHash} RETURNING org,operator_id,agent_principal_id,pkce_verifier_cipher,(expires_at>clock_timestamp()) AS live`;
		if (!consent) return refuse(operator, "state_invalid");
		// The operator's own browser session, not merely a holder of the state.
		if (consent.operator_id !== operator.id || consent.org !== operator.org)
			return refuse(operator, "session_mismatch");
		if (consent.live !== true) return refuse(operator, "state_expired");
		if (params.has("error")) return refuse(operator, "provider_denied");
		const code = params.get("code") ?? "";
		if (code.length < 1 || code.length > 2048)
			return refuse(operator, "invalid_request");
		const verifier = open(stateHash, consent.pkce_verifier_cipher);
		const exchanged = await tokenCall({
			grant_type: "authorization_code",
			code,
			redirect_uri: config.redirectUri,
			code_verifier: verifier,
		});
		const t = exchanged?.json;
		if (
			exchanged?.status !== 200 ||
			typeof t?.access_token !== "string" ||
			typeof t.expires_in !== "number" ||
			typeof t.id_token !== "string" ||
			typeof t.scope !== "string"
		)
			return refuse(operator, "token_exchange_failed");
		let email: string;
		let domain: unknown;
		try {
			const { payload } = await jwtVerify(t.id_token, keys, {
				issuer: config.endpoints.issuer,
				audience: config.clientId,
				algorithms: ["RS256"],
			});
			if (typeof payload.email !== "string" || payload.email_verified !== true)
				throw new Error("claims");
			email = payload.email;
			domain = payload.hd;
		} catch {
			return refuse(operator, "id_token_invalid");
		}
		// A verified hosted domain on the org allowlist; none configured means
		// none accepted. The address's own domain must agree.
		if (
			typeof domain !== "string" ||
			!config.hostedDomains.includes(domain) ||
			!email.endsWith(`@${domain}`)
		)
			return refuse(operator, "hd_mismatch");
		const granted = new Set(t.scope.split(" "));
		if (requiredGranted.some((scope) => !granted.has(scope)))
			return refuse(operator, "scope_missing");
		if (typeof t.refresh_token !== "string" || !t.refresh_token)
			return refuse(operator, "refresh_token_missing");
		const refreshToken = t.refresh_token;
		const accessToken = t.access_token;
		const expiresIn = Math.max(1, Math.floor(t.expires_in));
		const stored = await store.transaction(async (tx) => {
			const [agent] =
				await tx`SELECT id FROM gw_principal WHERE id=${consent.agent_principal_id} AND org=${operator.org} AND kind='agent' AND enabled=true`;
			if (!agent) return undefined;
			const [existing] =
				await tx`SELECT id,external_subject FROM gw_upstream_connection WHERE principal_id=${consent.agent_principal_id} AND provider=${provider} FOR UPDATE`;
			const id: string = existing?.id ?? crypto.randomUUID();
			const cipher = seal(
				aadOf(id, operator.org, consent.agent_principal_id),
				JSON.stringify({ access: accessToken, refresh: refreshToken }),
			);
			const scopes = [...granted].sort().join(" ");
			let identityChanged = false;
			if (existing) {
				// Reconnect upserts in place: same id, so the grant and any
				// pending approval stay addressable. Only a different mailbox
				// moves identity_version.
				identityChanged = existing.external_subject !== email;
				await tx`UPDATE gw_upstream_connection SET state='active',secret_cipher=${cipher},key_version=${keyVersion},expires_at=clock_timestamp()+(${expiresIn}*interval '1 second'),secret_version=secret_version+1,identity_version=identity_version+${identityChanged ? 1 : 0},external_subject=${email},hosted_domain=${domain},scopes=${scopes},refresh_intent_at=NULL,fault_code=NULL,updated_at=clock_timestamp() WHERE id=${id}`;
			} else {
				await tx`INSERT INTO gw_upstream_connection(id,org,principal_id,provider,external_subject,hosted_domain,scopes,secret_cipher,key_version,expires_at) VALUES (${id},${operator.org},${consent.agent_principal_id},${provider},${email},${domain},${scopes},${cipher},${keyVersion},clock_timestamp()+(${expiresIn}*interval '1 second'))`;
			}
			await audited(
				tx,
				operator.org,
				"connection.connect",
				operator.id,
				consent.agent_principal_id,
				{
					connection: id,
					provider,
					reconnect: existing ? "true" : "false",
					identity_changed: identityChanged ? "true" : "false",
				},
			);
			return id;
		});
		return stored ? "connected" : refuse(operator, "agent_invalid");
	}

	// ---- credential resolution + refresh --------------------------------------
	type Row = {
		id: string;
		org: string;
		principal_id: string;
		secret_cipher: string;
		secret_version: number;
		expires_at: Date;
	};
	const activeRow = async (org: string, principal: string) => {
		const [row] =
			await sql`SELECT id,org,principal_id,secret_cipher,secret_version,expires_at FROM gw_upstream_connection WHERE org=${org} AND principal_id=${principal} AND provider=${provider} AND state='active' AND secret_cipher IS NOT NULL`;
		return row as Row | undefined;
	};
	const secretOf = (row: Row) =>
		JSON.parse(
			open(aadOf(row.id, row.org, row.principal_id), row.secret_cipher),
		) as { access: string; refresh: string };
	const bearer = (access: string) => `Bearer ${access}`;

	const markFailed = (row: Row, fault: "invalid_grant") =>
		store.transaction(async (tx) => {
			const done =
				await tx`UPDATE gw_upstream_connection SET state='refresh_failed',secret_cipher=NULL,fault_code=${fault},refresh_intent_at=NULL,updated_at=clock_timestamp() WHERE id=${row.id} AND secret_version=${row.secret_version} AND state='active' RETURNING id`;
			if (done.length)
				await audited(
					tx,
					row.org,
					"connection.refresh_failed",
					"gateway-internal",
					row.principal_id,
					{ connection: row.id, provider, fault },
				);
		});

	const inflight = new Map<string, Promise<string>>();
	async function refreshRow(row: Row): Promise<string> {
		// ponytail: intent is committed first, in its own statement, so a lost
		// secret write leaves a stamped intent for the reaper. Only the reaper
		// clears a stamped intent: nothing here takes it over, because the
		// former refresh token may already be rotated and is never replayed.
		// In-process join per serving instance; a second instance sees a stamped
		// intent and fails closed until it clears (add a row-lock wait if more
		// than one instance serves).
		const claimed =
			await sql`UPDATE gw_upstream_connection SET refresh_intent_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=${row.id} AND secret_version=${row.secret_version} AND state='active' AND refresh_intent_at IS NULL RETURNING id`;
		if (!claimed.length) {
			const current = await activeRow(row.org, row.principal_id);
			return current && current.secret_version > row.secret_version
				? bearer(secretOf(current).access)
				: "";
		}
		const secret = secretOf(row);
		const result = await tokenCall({
			grant_type: "refresh_token",
			refresh_token: secret.refresh,
		});
		const t = result?.json;
		if (result?.status === 400 && t?.error === "invalid_grant") {
			await markFailed(row, "invalid_grant");
			return "";
		}
		// No answer (timeout, transport) leaves the intent stamped: whether the
		// provider rotated is unknown, so the reaper decides, never a replay.
		if (!result) return "";
		if (
			result.status !== 200 ||
			typeof t?.access_token !== "string" ||
			typeof t.expires_in !== "number"
		) {
			// The provider answered with a refusal: nothing rotated.
			await sql`UPDATE gw_upstream_connection SET refresh_intent_at=NULL WHERE id=${row.id} AND secret_version=${row.secret_version} AND state='active'`;
			return "";
		}
		const next = {
			access: t.access_token,
			refresh:
				typeof t.refresh_token === "string" && t.refresh_token
					? t.refresh_token
					: secret.refresh,
		};
		const expiresIn = Math.max(1, Math.floor(t.expires_in));
		// The second commit. If it fails here the provider may already have
		// rotated the refresh token and the intent stays stamped; the reaper
		// clears the secret rather than ever reusing the former one.
		const written =
			await sql`UPDATE gw_upstream_connection SET secret_cipher=${seal(aadOf(row.id, row.org, row.principal_id), JSON.stringify(next))},expires_at=clock_timestamp()+(${expiresIn}*interval '1 second'),secret_version=secret_version+1,refresh_intent_at=NULL,updated_at=clock_timestamp() WHERE id=${row.id} AND secret_version=${row.secret_version} AND state='active' RETURNING id`;
		return written.length ? bearer(next.access) : "";
	}

	/** The caller's own Gmail credential, `""` when there is none to use. A
	 * delegated caller and a caller without a connection are the same answer. */
	async function resolveCredential(
		ctx: CredentialContext | undefined,
		options?: { refresh: true },
		signal?: AbortSignal,
	): Promise<string> {
		if (!ctx || ctx.delegated) return "";
		const row = await activeRow(ctx.org, ctx.subject);
		if (!row) return "";
		if (
			options?.refresh !== true &&
			row.expires_at.getTime() > Date.now() + 60_000
		)
			return bearer(secretOf(row).access);
		// The refresh itself is server-bounded and finishes whether or not this
		// caller waits: a leaving caller aborts only its own wait.
		let work = inflight.get(row.id);
		if (!work) {
			work = refreshRow(row).finally(() => inflight.delete(row.id));
			inflight.set(row.id, work);
		}
		if (!signal) return work;
		return Promise.race([
			work,
			new Promise<never>((_, reject) => {
				const stop = () => reject(new Denied(499, "cancelled"));
				if (signal.aborted) stop();
				else signal.addEventListener("abort", stop, { once: true });
			}),
		]);
	}

	/** Pure bookkeeping, run from the maintenance loop. */
	async function reap() {
		await sql`DELETE FROM gw_connection_consent WHERE expires_at<clock_timestamp()`;
		await store.transaction(async (tx) => {
			const lost =
				await tx`UPDATE gw_upstream_connection SET state='refresh_failed',secret_cipher=NULL,fault_code='refresh_commit_lost',refresh_intent_at=NULL,updated_at=clock_timestamp() WHERE state='active' AND refresh_intent_at IS NOT NULL AND refresh_intent_at<clock_timestamp()-(${staleSeconds}*interval '1 second') RETURNING id,org,principal_id`;
			for (const row of lost)
				await audited(
					tx,
					row.org,
					"connection.refresh_failed",
					"gateway-internal",
					row.principal_id,
					{ connection: row.id, provider, fault: "refresh_commit_lost" },
				);
		});
	}

	// ---- approval binding ----------------------------------------------------
	const bindingOf = (id: string, identityVersion: number) =>
		hex(canonicalJson([integrationId, id, identityVersion]));
	/** Enqueue time: the caller's own active connection, or none. */
	async function link(who: Who) {
		if (who.delegated) return undefined;
		const [row] =
			await sql`SELECT id,identity_version,external_subject FROM gw_upstream_connection WHERE org=${who.org} AND principal_id=${who.subject} AND provider=${provider} AND state='active' AND secret_cipher IS NOT NULL`;
		return row
			? {
					binding: bindingOf(row.id, row.identity_version),
					mailbox: row.external_subject as string,
				}
			: undefined;
	}
	/** Claim time, inside the claim transaction: the live binding, or none. */
	async function live(tx: TransactionSql, who: Who) {
		if (who.delegated) return undefined;
		const [row] =
			await tx`SELECT id,identity_version FROM gw_upstream_connection WHERE org=${who.org} AND principal_id=${who.subject} AND provider=${provider} AND state='active' AND secret_cipher IS NOT NULL`;
		return row ? bindingOf(row.id, row.identity_version) : undefined;
	}
	/** The sender of a typed send: always the caller's own connection. */
	async function mailboxOf(who: Who) {
		const found = await link(who);
		if (!found) throw new Error("not_connected");
		return found.mailbox;
	}

	// ---- disconnect ----------------------------------------------------------
	async function disconnect(operator: { org: string; id: string }, id: string) {
		if (typeof id !== "string" || !uuidShape.test(id))
			throw new Denied(404, "not_found");
		const principal = await store.transaction(async (tx) => {
			const [row] =
				await tx`SELECT id,principal_id,state FROM gw_upstream_connection WHERE id=${id} AND org=${operator.org} FOR UPDATE`;
			if (!row) throw new Denied(404, "not_found");
			if (row.state !== "disabled") {
				await tx`UPDATE gw_upstream_connection SET state='disabled',secret_cipher=NULL,expires_at=NULL,refresh_intent_at=NULL,fault_code=NULL,secret_version=secret_version+1,updated_at=clock_timestamp() WHERE id=${id}`;
				await audited(
					tx,
					operator.org,
					"connection.disconnect",
					operator.id,
					row.principal_id,
					{ connection: id, provider },
				);
			}
			return row.principal_id as string;
		});
		// Pending approvals go through the S2b cancel primitive, one by one, so
		// decider and audit invariants hold. Nothing is revoked at Google.
		let cancelled = 0;
		if (approvals) {
			const pending =
				await sql`SELECT id FROM gw_tool_approval WHERE org=${operator.org} AND actor=${principal} AND operation LIKE ${`${integrationId}.%`} AND state IN ('pending','approved')`;
			for (const approval of pending)
				try {
					await approvals.systemCancel(approval.id, operator.org);
					cancelled++;
				} catch {
					// Decided or expired meanwhile: nothing left to withdraw.
				}
		}
		return { cancelled };
	}

	/** Operator view: identifiers, state and a closed fault code; never a
	 * secret column. */
	const list = (org: string) =>
		sql`SELECT id,principal_id AS agent,provider,external_subject AS mailbox,hosted_domain AS domain,state,fault_code AS fault,identity_version AS "identityVersion" FROM gw_upstream_connection WHERE org=${org} ORDER BY created_at,id`;

	return Object.freeze({
		start,
		callback,
		disconnect,
		list,
		resolveCredential,
		reap,
		link,
		live,
		mailboxOf,
	});
}
export type UpstreamConnections = ReturnType<typeof upstreamConnections>;
