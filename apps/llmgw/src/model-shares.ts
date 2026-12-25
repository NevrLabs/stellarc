import { createHash } from "node:crypto";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import {
	Denied,
	type gatewayStore,
	type Principal,
} from "../../../packages/core-auth/src/store";
import type { ProviderRoute } from "./provider-routing";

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
	const scope = (sql: SqlClient, principal: string) =>
		sql`org = ${org} AND principal = ${principal}
			AND connection = ${connection} AND NOT revoked`;
	// Issuer-token users, and only they, may use any current share in the
	// org: a human the issuer vouches for carries the origin marker that
	// the issuer upsert alone writes. An id prefix is only a name. Everyone
	// else is principal-scoped, as before the issuer, and must be an agent.
	const issuerHuman = (actor: Principal) =>
		actor.kind === "human" && actor.origin === "stellarc-auth";
	const useScope = (sql: SqlClient, actor: Principal) =>
		issuerHuman(actor)
			? sql`org = ${org} AND connection = ${connection} AND NOT revoked`
			: scope(sql, actor.id);
	const eligible = (sql: SqlClient, actor: Principal, share?: string) =>
		sql`${useScope(sql, actor)} AND expires_at > clock_timestamp()
			AND ${share === undefined ? sql`remaining > 0` : sql`id = ${share}`}`;
	const inScope = (actor: Principal) =>
		actor.org === org && (issuerHuman(actor) || actor.kind === "agent");
	const current = async (run: RunSql, actor: Principal, share?: string) => {
		if (!inScope(actor)) return false as const;
		const [row] = await run(
			Effect.flatMap(
				SqlClient,
				(sql) => sql<{ id: string }>`SELECT id FROM gw_model_share
					WHERE ${eligible(sql, actor, share)} LIMIT 1`,
			),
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
					const sql = yield* SqlClient;
					// The admission lock serializes this select+update; reserving one row
					// matters once an org-scope human can see shares issued to agents.
					const [candidate] = yield* sql<{ id: string }>`
						SELECT id FROM gw_model_share
						WHERE ${eligible(sql, actor)} LIMIT 1`;
					if (!candidate) return [];
					return yield* sql<{ id: string }>`UPDATE gw_model_share
						SET remaining = remaining - 1
						WHERE id = ${candidate.id} AND remaining > 0 RETURNING id`;
				}),
			);
			return row ? { share: row.id, connection, alias } : (false as const);
		},
		async issue(
			operator: string,
			principal: string,
			ttl: number,
			calls: number,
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
						const sql = yield* SqlClient;
						yield* sql`UPDATE gw_model_share SET revoked = true
							WHERE ${scope(sql, principal)}`;
						yield* sql`INSERT INTO gw_model_share
							(id, org, principal, connection, expires_at, remaining,
								revoked, issued_by)
							VALUES (${share}, ${org}, ${principal}, ${connection},
								clock_timestamp() + ${ttl}::int * interval '1 second',
								${calls}, false, ${operator})`;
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
			});
		},
		async revoke(operator: string, share: string) {
			return store.admissionTransaction(async (tx, run) => {
				const [allowed] =
					await tx`SELECT 1 FROM gw_principal WHERE id=${operator} AND org=${org} AND kind='human' AND enabled AND permissions ? 'manage'`;
				if (!allowed) throw new Denied(403, "share_scope_denied");
				const [row] = await run(
					Effect.flatMap(
						SqlClient,
						(sql) => sql<{ principal: string }>`UPDATE gw_model_share
							SET revoked = true
							WHERE id = ${share} AND org = ${org}
								AND connection = ${connection} AND NOT revoked
							RETURNING principal`,
					),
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
			});
		},
	};
}
