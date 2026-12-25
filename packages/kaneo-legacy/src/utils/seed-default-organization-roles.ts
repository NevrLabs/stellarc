import { DEFAULT_ROLE_NAMES, defaultRolePayloads } from "@kaneo/permissions";
import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Array as Arr, Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";

/**
 * Backfill the editable default roles (viewer/member/admin) for every
 * organization that's missing them. Runs on API startup after the
 * migrations.
 *
 * These three roles used to be static (compiled into better-auth's
 * `roles` config). They were converted to DB rows so admins can override
 * them per organization — but that means existing organizations, which were
 * created before the switch, have no rows yet. Without this backfill,
 * better-auth's dynamic-access-control resolution would treat them as
 * having an empty permission set on existing organizations.
 *
 * Idempotent: only inserts rows that aren't already present.
 */
export async function seedDefaultOrganizationRoles() {
  try {
    await runSql(seed);
  } catch (error) {
    console.error("❌ Failed to seed default organization roles:", error);
    throw error;
  }
}

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient;

  const tableExists = yield* sql`
    SELECT EXISTS (
      SELECT 1
      FROM information_schema.tables
      WHERE table_name = 'organization_role'
    ) AS exists;
  `;

  if (tableExists[0]?.exists !== true) {
    console.log(
      "🛈 organization_role table does not exist — skipping default-role seed.",
    );
    return;
  }

  const organizations = yield* sql<{ id: string }>`SELECT id FROM organization`;

  const existingRows = yield* sql<{ organizationId: string; role: string }>`
    SELECT organization_id AS "organizationId", role
    FROM organization_role
    WHERE role IN ${sql.in(DEFAULT_ROLE_NAMES)}`;

  const present = new Set(
    existingRows.map((r) => `${r.organizationId}:${r.role}`),
  );

  const now = PgTypes.timestamp(new Date());
  const rows = organizations.flatMap(({ id }) =>
    DEFAULT_ROLE_NAMES.filter((name) => !present.has(`${id}:${name}`)).map(
      (name) => ({
        id: createId(),
        organization_id: id,
        role: name,
        permission: JSON.stringify(defaultRolePayloads[name]),
        created_at: now,
        updated_at: now,
      }),
    ),
  );

  if (rows.length === 0) {
    return;
  }

  // Postgres' bind protocol caps parameters at 65535 per query, so insert
  // in chunks. 6 columns × 1000 rows = 6000 params per batch, leaving ample
  // headroom even for instances with tens of thousands of organizations.
  for (const batch of Arr.chunksOf(rows, 1000)) {
    yield* sql`INSERT INTO organization_role ${sql.insert(batch)}`;
  }
  console.log(
    `✅ Seeded ${rows.length} default organization role row(s) across ${organizations.length} organization(s).`,
  );
});
