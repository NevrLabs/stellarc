import { createHash } from "node:crypto";
import { and, eq, gt, sql } from "drizzle-orm";
import {
	boolean,
	integer,
	pgTable,
	text,
	timestamp,
	uuid,
} from "drizzle-orm/pg-core";
import { Effect } from "effect";
import type { AnySpan } from "effect/Tracer";
import {
	Denied,
	type gatewayStore,
	type Principal,
} from "../../../packages/core-auth/src/store";
import { make } from "../../../packages/drizzle-effect/src/index";
import type { ProviderRoute } from "./provider-routing";

const shares = pgTable("gw_model_share", {
	id: uuid().primaryKey(),
	org: text().notNull(),
	principal: text().notNull(),
	connection: text().notNull(),
	expires: timestamp("expires_at", { withTimezone: true }).notNull(),
	remaining: integer().notNull(),
	revoked: boolean().notNull(),
	issuedBy: text("issued_by").notNull(),
});

type Store = ReturnType<typeof gatewayStore>;
type RunSql = Parameters<Parameters<Store["admissionTransaction"]>[0]>[1];

export function modelShares(
	store: Store,
	org: string,
	project: string,
	route: ProviderRoute,
) {
	const { alias, endpoint, model, credential } = route;
	// Bind grants to the configured authority, not a mutable alias alone.
	const connection = createHash("sha256")
		.update(JSON.stringify([org, project, alias, endpoint, model, credential]))
		.digest("hex");
	const scope = (principal: string) =>
		and(
			eq(shares.org, org),
			eq(shares.principal, principal),
			eq(shares.connection, connection),
			eq(shares.revoked, false),
		);
	// Issuer-token users, and only they, may use any current share in the
	// org: a human the issuer vouches for carries the origin marker that
	// the issuer upsert alone writes. An id prefix is only a name. Everyone
	// else is principal-scoped, as before the issuer, and must be an agent.
	const issuerHuman = (actor: Principal) =>
		actor.kind === "human" && actor.origin === "stellarc-auth";
	const useScope = (actor: Principal) =>
		issuerHuman(actor)
			? and(
					eq(shares.org, org),
					eq(shares.connection, connection),
					eq(shares.revoked, false),
				)
			: scope(actor.id);
	const eligible = (actor: Principal, share?: string) =>
		and(
			useScope(actor),
			gt(shares.expires, sql`clock_timestamp()`),
			share === undefined ? gt(shares.remaining, 0) : eq(shares.id, share),
		);
	const inScope = (actor: Principal) =>
		actor.org === org && (issuerHuman(actor) || actor.kind === "agent");
	const current = async (run: RunSql, actor: Principal, share?: string) => {
		if (!inScope(actor)) return false as const;
		const [row] = await run(
			Effect.gen(function* () {
				const db = yield* make();
				return yield* db
					.select({ id: shares.id })
					.from(shares)
					.where(eligible(actor, share))
					.limit(1);
			}),
		);
		return row ? { share: row.id, connection, alias } : (false as const);
	};
	return {
		connection,
		async check(run: RunSql, actor: Principal, share?: string) {
			return (await current(run, actor, share)) !== false;
		},
		async inspect(run: RunSql, actor: Principal) {
			return current(run, actor);
		},
		async reserve(run: RunSql, actor: Principal) {
			if (!inScope(actor)) return false as const;
			const [row] = await run(
				Effect.gen(function* () {
					const db = yield* make();
					// The admission lock serializes this select+update; reserving one row
					// matters once an org-scope human can see shares issued to agents.
					const [candidate] = yield* db
						.select({ id: shares.id })
						.from(shares)
						.where(eligible(actor))
						.limit(1);
					if (!candidate) return [];
					return yield* db
						.update(shares)
						.set({ remaining: sql`${shares.remaining} - 1` })
						.where(and(eq(shares.id, candidate.id), gt(shares.remaining, 0)))
						.returning({ id: shares.id });
				}),
			);
			return row ? { share: row.id, connection, alias } : (false as const);
		},
		/** `span` is the caller's request span: the admission SQL runs under it. */
		async issue(
			operator: string,
			principal: string,
			ttl: number,
			calls: number,
			span?: AnySpan,
		) {
			if (
				!Number.isInteger(ttl) ||
				ttl < 1 ||
				ttl > 3600 ||
				!Number.isInteger(calls) ||
				calls < 1 ||
				calls > 1000
			)
				throw new Denied(400, "invalid_model_share");
			return store.admissionTransaction(async (tx, run) => {
				const [allowed] =
					await tx`SELECT 1 FROM gw_principal WHERE id=${operator} AND org=${org} AND kind='human' AND enabled AND permissions ? 'manage'`;
				const [agent] =
					await tx`SELECT 1 FROM gw_principal WHERE id=${principal} AND org=${org} AND kind='agent' AND enabled AND permissions ? 'llm:stream'`;
				if (!allowed || !agent) throw new Denied(403, "share_scope_denied");
				const share = crypto.randomUUID();
				await run(
					Effect.gen(function* () {
						const db = yield* make();
						yield* db
							.update(shares)
							.set({ revoked: true })
							.where(scope(principal));
						yield* db.insert(shares).values({
							id: share,
							org,
							principal,
							connection,
							expires: sql`clock_timestamp() + ${ttl}::int * interval '1 second'`,
							remaining: calls,
							revoked: false,
							issuedBy: operator,
						});
					}),
				);
				await store.audit(
					tx,
					org,
					"model_share.issue",
					operator,
					principal,
					share,
					"",
					{ share, connection, alias },
				);
				return share;
			}, span);
		},
		async revoke(operator: string, share: string, span?: AnySpan) {
			return store.admissionTransaction(async (tx, run) => {
				const [allowed] =
					await tx`SELECT 1 FROM gw_principal WHERE id=${operator} AND org=${org} AND kind='human' AND enabled AND permissions ? 'manage'`;
				if (!allowed) throw new Denied(403, "share_scope_denied");
				const [row] = await run(
					Effect.gen(function* () {
						const db = yield* make();
						return yield* db
							.update(shares)
							.set({ revoked: true })
							.where(
								and(
									eq(shares.id, share),
									eq(shares.org, org),
									eq(shares.connection, connection),
									eq(shares.revoked, false),
								),
							)
							.returning({ principal: shares.principal });
					}),
				);
				if (!row) throw new Denied(404, "model_share_not_found");
				await store.audit(
					tx,
					org,
					"model_share.revoke",
					operator,
					row.principal,
					share,
					"",
					{ share, connection, alias },
					true,
				);
			}, span);
		},
	};
}
