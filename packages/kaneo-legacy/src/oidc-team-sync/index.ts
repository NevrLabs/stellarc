import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { validator } from "hono-openapi";
import * as v from "valibot";
import { runSql } from "../database/effect-sql";
import getSettings from "../utils/get-settings";
import { isInstanceAdmin } from "../utils/is-instance-admin";
import { CONFIG, type ConfigRow } from "./rows";

const bodySchema = v.object({
  organizationId: v.pipe(v.string(), v.minLength(1)),
  claimPath: v.pipe(
    v.string(),
    v.trim(),
    v.regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/),
  ),
  roleMappings: v.array(
    v.object({
      role: v.pipe(v.string(), v.trim(), v.minLength(1)),
      teamId: v.pipe(v.string(), v.minLength(1)),
    }),
  ),
});

const oidcTeamSync = new Hono<{
  Variables: {
    user: { role?: string | null } | null;
    userId: string;
  };
}>();

oidcTeamSync.use("*", async (c, next) => {
  // Claim mapping only exists in single-org mode. Refusing here means the
  // multi-org instance cannot read or write mapping config at all, so the
  // previous all-organizations read is unreachable rather than merely unused.
  if (!getSettings().singleOrgMode) {
    throw new HTTPException(404, {
      message:
        "OIDC claim mapping is only available in single-organization mode",
    });
  }
  if (!(await isInstanceAdmin(c))) {
    throw new HTTPException(403, {
      message: "Instance administrator required",
    });
  }
  await next();
});

oidcTeamSync.get("/", async (c) => {
  const [configs, teams] = await Promise.all([
    runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<ConfigRow>`SELECT ${sql.literal(CONFIG)}
          FROM oidc_team_sync_config`,
      ),
    ),
    runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{
          id: string;
          name: string;
          source: string;
          organizationId: string;
          organizationName: string;
        }>`SELECT team.id, team.name, team.source,
            team.organization_id AS "organizationId",
            organization.name AS "organizationName"
          FROM team JOIN organization
            ON team.organization_id = organization.id`,
      ),
    ),
  ]);

  return c.json({ configs, teams });
});

oidcTeamSync.put("/", validator("json", bodySchema), async (c) => {
  const body = c.req.valid("json");
  const mappedTeamIds = [
    ...new Set(body.roleMappings.map(({ teamId }) => teamId)),
  ];

  if (mappedTeamIds.length > 0) {
    const eligibleTeams = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{ id: string }>`SELECT id FROM team
          WHERE organization_id = ${body.organizationId}
            AND source = 'oidc'`,
      ),
    );
    const eligibleIds = new Set(eligibleTeams.map(({ id }) => id));
    if (mappedTeamIds.some((teamId) => !eligibleIds.has(teamId))) {
      throw new HTTPException(400, {
        message:
          "Mappings may only target IdP-synced teams in this organization",
      });
    }
  }

  const [saved] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<ConfigRow>`INSERT INTO oidc_team_sync_config
          (organization_id, claim_path, role_mappings)
        VALUES (${body.organizationId}, ${body.claimPath},
          ${PgTypes.jsonb(body.roleMappings)})
        ON CONFLICT (organization_id) DO UPDATE SET
          claim_path = excluded.claim_path,
          role_mappings = excluded.role_mappings,
          updated_at = ${PgTypes.timestamp(new Date())}
        RETURNING ${sql.literal(CONFIG)}`,
    ),
  );

  return c.json(saved);
});

export default oidcTeamSync;
