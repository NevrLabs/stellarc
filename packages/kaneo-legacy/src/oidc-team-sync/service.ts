import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";
import getSettings from "../utils/get-settings";
import { CONFIG, type ConfigRow } from "./rows";

export function getClaimAtPath(claims: unknown, path: string): unknown {
  if (!claims || typeof claims !== "object") return undefined;
  return path
    .split(".")
    .filter(Boolean)
    .reduce<unknown>((value, segment) => {
      if (!value || typeof value !== "object" || Array.isArray(value))
        return undefined;
      return (value as Record<string, unknown>)[segment];
    }, claims);
}

export function normalizeRoles(value: unknown): Set<string> {
  if (Array.isArray(value))
    return new Set(
      value.filter((role): role is string => typeof role === "string"),
    );
  return typeof value === "string"
    ? new Set(value.split(/[ ,]+/).filter(Boolean))
    : new Set();
}

export function reconcileMappedTeamIds(
  currentIds: Iterable<string>,
  mappedIds: Iterable<string>,
  desiredIds: Iterable<string>,
) {
  const current = new Set(currentIds);
  const mapped = new Set(mappedIds);
  const desired = new Set(desiredIds);
  return {
    add: Array.from(desired).filter((id) => !current.has(id)),
    remove: Array.from(current).filter(
      (id) => mapped.has(id) && !desired.has(id),
    ),
  };
}

function decodeJwtPayload(
  token: string,
): Record<string, unknown> | null {
  try {
    const payload = token.split(".")[1];
    return payload
      ? JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
      : null;
  } catch {
    return null;
  }
}

/** Puts a person in the teams that their provider's last ID token gives them. */
export async function syncOidcTeams(userId: string) {
  // Claim mapping is a single-org-mode capability. With multiple organizations
  // a claim has no unambiguous target, so the feature is off rather than
  // guessing which organization an IdP claim was meant for.
  if (!getSettings().singleOrgMode) return;
  const memberships = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ organizationId: string }>`
        SELECT organization_id AS "organizationId" FROM organization_member
        WHERE user_id = ${userId}`,
    ),
  );
  if (!memberships.length) return;
  const organizationIds = memberships.map((item) => item.organizationId);
  const configs = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<ConfigRow>`SELECT ${sql.literal(CONFIG)}
        FROM oidc_team_sync_config
        WHERE organization_id IN ${sql.in(organizationIds)}`,
    ),
  );
  await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      sql.withTransaction(
        Effect.gen(function* () {
          // Two sign-ins at once would both add the person to the same team.
          yield* sql`SELECT 1 FROM "user" WHERE id = ${userId} FOR NO KEY UPDATE`;
          // Read behind the lock: whoever comes last applies the newest token.
          const [account] = yield* sql<{ idToken: string | null }>`
            SELECT id_token AS "idToken" FROM account
            WHERE user_id = ${userId} AND provider_id = 'custom'
            ORDER BY updated_at DESC
            LIMIT 1`;
          const claims = account?.idToken && decodeJwtPayload(account.idToken);
          if (!claims) return;
          for (const config of configs)
            yield* applyMapping(sql, userId, claims, config);
        }),
      ),
    ),
  );
}

/** Runs in the caller's transaction: every query goes through its `sql`. */
const applyMapping = Effect.fn("applyOidcTeamMapping")(function* (
  sql: SqlClient,
  userId: string,
  claims: unknown,
  config: ConfigRow,
) {
  const roles = normalizeRoles(getClaimAtPath(claims, config.claimPath));
  const requested = Array.from(
    new Set(config.roleMappings.map((item) => item.teamId)),
  );
  if (!requested.length) return;
  const eligible = yield* sql<{ id: string }>`SELECT id FROM team
    WHERE organization_id = ${config.organizationId} AND source = 'oidc'
      AND id IN ${sql.in(requested)}`;
  const authoritative = eligible.map((team) => team.id);
  if (!authoritative.length) return;
  const current = yield* sql<{ teamId: string }>`
    SELECT team_id AS "teamId" FROM team_member
    WHERE user_id = ${userId} AND team_id IN ${sql.in(authoritative)}`;
  const desired = config.roleMappings
    .filter(
      (item) => roles.has(item.role) && authoritative.includes(item.teamId),
    )
    .map((item) => item.teamId);
  const changes = reconcileMappedTeamIds(
    current.map((item) => item.teamId),
    authoritative,
    desired,
  );
  if (changes.remove.length)
    yield* sql`DELETE FROM team_member
      WHERE user_id = ${userId} AND team_id IN ${sql.in(changes.remove)}`;
  const [first, ...rest] = changes.add.map((teamId) => ({
    id: createId(),
    team_id: teamId,
    user_id: userId,
    created_at: PgTypes.timestamp(new Date()),
  }));
  if (first)
    yield* sql`INSERT INTO team_member ${sql.insert([first, ...rest])}`;
});
