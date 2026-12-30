// Used only by run-grants-check. No issuer route, production DDL or configuration.
import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { Effect } from "effect";
import type { JWTPayload } from "jose";
import { Pool } from "pg";
import { z } from "zod";
import { readActiveAgent } from "./agents";
import { authApps } from "./apps";
import { Refused, roles } from "./area";
import { audit } from "./audit";
import { openDatabase, run, type Sql, transaction } from "./db";
import { assertInstance, signingInstance } from "./instance";
import { stellarcIssuer } from "./issuer";
import { loadSecrets, outerSecret } from "./secrets";

const jwt = z.string().min(1).max(4096);
const command = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.literal("issue"),
		id: z.uuid(),
		machine: jwt,
		user: jwt,
	}),
	z.strictObject({
		action: z.literal("consume"),
		id: z.uuid(),
		machine: jwt,
		proof: z.string().max(128),
		operation: z.string(),
	}),
	z.strictObject({ action: z.literal("revoke"), id: z.uuid(), token: jwt }),
]);

function requireGrant(ok: unknown, reason: string): asserts ok {
	if (!ok) throw new Refused(403, reason);
}

type Run = Record<
	| "assignment"
	| "locator"
	| "agent"
	| "org"
	| "sponsor"
	| "run"
	| "runtime"
	| "source"
	| "source_aud"
	| "target"
	| "target_aud"
	| "operation"
	| "public_key"
	| "state"
	| "sid",
	string
> & { attempt: number; lease: Date; expires: Date | null };

const session = Effect.fnUntraced(function* (
	sql: Sql,
	sub: string,
	sid: string,
) {
	const [live] = yield* sql<{
		until: Date;
	}>`SELECT s."expiresAt" AS until FROM session s JOIN "user" u ON u.id=s."userId"
 WHERE s.id=${sid} AND u.id=${sub} AND s."expiresAt">clock_timestamp() AND u.banned IS NOT TRUE`;
	requireGrant(live, "session");
	return live.until.getTime();
});

export function fixtureRunGrants(
	sql: Sql,
	apps: ReturnType<typeof authApps>,
	verifyAccessToken: (token: string) => Promise<JWTPayload>,
	options: {
		fixture: true;
		origin: string;
		afterEligibility?: () => Promise<void>;
	},
) {
	requireGrant(options.fixture === true, "fixture_only");
	async function token(value: string) {
		const claims = await verifyAccessToken(value).catch(() => null);
		requireGrant(
			claims &&
				typeof claims.exp === "number" &&
				typeof claims.jti === "string" &&
				claims.jti,
			"token",
		);
		return claims;
	}
	function binding(c: JWTPayload, client: string, audience: string) {
		const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
		requireGrant(
			c.azp === client &&
				c.client_id === client &&
				aud.includes(audience) &&
				aud.every(
					(a) =>
						a === audience ||
						a === `${options.origin}/api/auth/oauth2/userinfo`,
				),
			"binding",
		);
	}
	return async (value: z.input<typeof command>) => {
		let actor = "anonymous";
		let subject = "anonymous";
		const detail: Record<string, unknown> = {};
		let recording = false;
		/** An audit row that somebody else committed since the snapshot refuses ours
		 * (40001). Nothing was kept, so this decides again, on what is true now. */
		const afresh = async <A, E>(
			...work: Parameters<typeof transaction<A, E>>
		): Promise<A> => {
			for (let left = 9; ; left--) {
				recording = false;
				try {
					return await transaction(...work);
				} catch (e) {
					const lost = recording && (e as { code?: string })?.code === "40001";
					if (!lost || !left) throw e;
				}
			}
		};
		try {
			const parsed = command.safeParse(value);
			requireGrant(parsed.success, "command");
			const input = parsed.data;
			detail.action = input.action;
			detail.id = input.id;
			const caller = await token(
				input.action === "revoke" ? input.token : input.machine,
			);
			const user = input.action === "issue" ? await token(input.user) : null;
			const target = input.action === "consume";
			const revoke = input.action === "revoke";
			return await afresh(
				sql,
				Effect.gen(function* () {
					// Updating the same row fences all contenders, including two issuers.
					// A stale waiter gets 40001 here, which ends it.
					const key =
						input.action === "issue"
							? sql`assignment=${input.id}`
							: target
								? sql`locator=${input.id}`
								: sql`(assignment=${input.id} OR locator=${input.id})`;
					const [r] =
						yield* sql<Run>`SELECT * FROM fixture_run WHERE ${key} FOR UPDATE`;
					requireGrant(r, "unknown");
					const {
						assignment,
						locator,
						agent,
						org,
						sponsor,
						run,
						attempt,
						runtime,
						source,
						source_aud,
						target: gateway,
						target_aud,
						operation,
					} = r;
					subject = `user:${sponsor}`;
					Object.assign(detail, {
						assignment,
						locator,
						agent,
						org,
						run,
						attempt,
						runtime,
						source,
						gateway,
						operation,
					});
					const client = target ? gateway : source;
					binding(caller, client, target ? target_aud : source_aud);
					if (!revoke || caller.sid === undefined) {
						requireGrant(
							caller.sub === client &&
								caller.sid === undefined &&
								caller.scope === "apps:register",
							"machine",
						);
						actor = `client:${client}`;
					}
					const [registered] = yield* sql<{
						n: number;
					}>`SELECT count(DISTINCT a.app)::int AS n FROM auth_app a
	 JOIN "oauthClient" c ON c."clientId"=a.client_id AND c.disabled=false
	 JOIN "oauthResource" o ON o.identifier=a.audience AND o.disabled=false
	 JOIN "oauthClientResource" l ON l."clientId"=a.client_id AND l."resourceId"=a.audience
	 WHERE (a.app,a.client_id,a.audience) = ('harness',${source},${source_aud})
	 OR (NOT ${revoke} AND (a.app,a.client_id,a.audience) = ('gateway',${gateway},${target_aud}))`;
					requireGrant(registered.n === (revoke ? 1 : 2), "registration");
					if (!revoke || caller.sid === undefined) {
						const [allowed] =
							yield* sql`SELECT 1 FROM fixture_pair WHERE source=${source} AND target=${gateway}`;
						requireGrant(allowed, "pair");
					}
					requireGrant(
						r.state === (input.action === "issue" ? "pending" : "issued") ||
							(revoke && r.state === "pending"),
						"terminal",
					);
					let deadline = Number(caller.exp) * 1000;
					if (revoke && caller.sid !== undefined) {
						requireGrant(
							typeof caller.sub === "string" &&
								typeof caller.sid === "string" &&
								caller.scope === "openid",
							"user",
						);
						deadline = Math.min(
							deadline,
							yield* session(sql, caller.sub, caller.sid),
						);
						actor = `user:${caller.sub}`;
						if (caller.sub !== sponsor) {
							const [member] =
								yield* sql`SELECT m.role FROM member m JOIN auth_platform p ON p.org_id=m."organizationId" WHERE m."userId"=${caller.sub}`;
							requireGrant(
								member && roles(member.role).includes("owner"),
								"revoker",
							);
						}
					}
					let sid = r.sid;
					let expires = r.expires;
					let id = locator as string | null;
					if (!revoke) {
						if (user) {
							binding(user, source, source_aud);
							requireGrant(
								typeof user.sid === "string" && user.scope === "openid",
								"user",
							);
							requireGrant(user.sub === sponsor, "sponsor");
							sid = user.sid;
						}
						if (input.action === "consume") {
							requireGrant(input.operation === operation, "operation");
							const key = createPublicKey({
								format: "jwk",
								key: { kty: "OKP", crv: "Ed25519", x: r.public_key },
							});
							const message = JSON.stringify([
								"fixture/status/v1",
								locator,
								assignment,
								run,
								attempt,
								runtime,
								agent,
								org,
								sponsor,
								gateway,
								target_aud,
								operation,
							]);
							requireGrant(
								verify(
									null,
									Buffer.from(message),
									key,
									Buffer.from(input.proof, "base64url"),
								),
								"proof",
							);
							actor = `agent:${agent}`;
						}
						const until = yield* session(sql, sponsor, sid);
						yield* Effect.promise(async () => options.afterEligibility?.());
						const has = (aud: string, permission: string) =>
							Effect.map(apps.heldPermissions(sql, sponsor, aud), (held) =>
								held.some(
									(x) => x.id === org && x.permissions.includes(permission),
								),
							);
						requireGrant(
							yield* has(source_aud, "harness:gateway:delegate"),
							"delegate",
						);
						requireGrant(yield* has(target_aud, operation), "human");
						const active = yield* readActiveAgent(sql, org, agent, target_aud);
						requireGrant(active.permissions.includes(operation), "agent");
						const limit = Math.min(
							Number(r.lease),
							until,
							user ? Number(user.exp) * 1000 : Number(r.expires),
						);
						if (user) {
							expires = new Date(Math.min(limit, Date.now() + 30_000));
							id = crypto.randomUUID();
							detail.locator = id;
						}
						deadline = Math.min(deadline, limit, Number(expires));
					}
					const state = revoke ? "revoked" : target ? "spent" : "issued";
					const [changed] =
						yield* sql`UPDATE fixture_run SET state=${state}, locator=${id}, expires=${expires}, sid=${sid}
	 WHERE assignment=${assignment} AND clock_timestamp()<${new Date(deadline)} RETURNING state`;
					requireGrant(changed, "expired");
					recording = true;
					yield* audit(sql, actor, `run.${input.action}`, subject, detail);
					requireGrant(Date.now() < deadline, "expired");
					return { id: id ?? assignment, expires: expires ?? new Date(0) };
				}),
				"BEGIN ISOLATION LEVEL REPEATABLE READ",
			);
		} catch (e) {
			const error =
				e instanceof Refused
					? e
					: (e as { code?: string })?.code === "40001"
						? new Refused(409, "conflict")
						: new Refused(503, "unavailable");
			await apps.record("run.deny", actor, subject, {
				...detail,
				reason: error.reason,
			});
			throw error;
		}
	};
}

// A fresh process, verifier and connections: one command, from stdin, replayed
// after a restart. Only the disposable database survives.
if (import.meta.main) {
	const [origin, dsn] = ["ORIGIN", "DATABASE_URL"].map((name) =>
		String(process.env[`STELLARC_AUTH_${name}`]),
	);
	const { sql, close } = await openDatabase(dsn, { maxConnections: 1 });
	const pool = new Pool({ connectionString: dsn, max: 1 });
	try {
		const secrets = await loadSecrets(sql, outerSecret(process.env));
		const apps = authApps(sql, {
			issuerOrigin: origin,
			hashSecret: async (v) => secrets.hashClientSecret(v),
		});
		const issuer = stellarcIssuer({
			origin,
			secrets,
			database: pool,
			resources: await apps.audiences(),
			isPlatformOwner: apps.isPlatformOwner,
			effectivePermissions: apps.effectivePermissions,
			instance: {
				id: await run(assertInstance(sql, origin)),
				current: () => signingInstance(pool),
			},
		});
		const execute = fixtureRunGrants(sql, apps, issuer.verifyAccessToken, {
			fixture: true,
			origin,
		});
		const input = JSON.parse(await Bun.stdin.text());
		assert.equal(input.action, "consume");
		const result = await execute(input).then(
			() => "allow",
			(e: unknown) => (e instanceof Refused ? e.reason : "error"),
		);
		console.log(result);
	} finally {
		await close();
		await pool.end();
	}
}
