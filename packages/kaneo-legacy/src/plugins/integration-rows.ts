import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";

/**
 * The integration of a board with one chat or webhook service: a row of
 * `integration`, at most one per board and type. `config` is JSON as text, and
 * holds the service's secrets: never answer a request with it.
 */
export type IntegrationRow = {
  id: string;
  boardId: string;
  type: string;
  config: string;
  isActive: boolean | null;
  createdAt: Date;
  updatedAt: Date;
};

type ChatType = "slack" | "discord" | "generic-webhook" | "telegram";

export async function findIntegration(boardId: string, type: ChatType) {
  const [integration] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<IntegrationRow>`SELECT id, board_id AS "boardId", type,
          config, is_active AS "isActive", created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM integration WHERE board_id = ${boardId} AND type = ${type}`,
    ),
  );
  return integration;
}

/** Creates the integration, active, or replaces the configuration it has.
 * `activate` also turns one on that was turned off. */
export async function saveIntegration(
  boardId: string,
  type: ChatType,
  config: object,
  { activate }: { activate: boolean },
) {
  await runSql(
    Effect.flatMap(
      SqlClient,
      (
        sql,
      ) => sql`INSERT INTO integration (id, board_id, type, config, is_active)
        VALUES (${createId()}, ${boardId}, ${type}, ${JSON.stringify(config)},
          true)
        ON CONFLICT (board_id, type) DO UPDATE SET config = EXCLUDED.config,
          updated_at = ${PgTypes.timestamp(new Date())}
          ${activate ? sql`, is_active = true` : sql``}`,
    ),
  );
}

export async function updateIntegration(
  id: string,
  { config, isActive }: { config: object; isActive?: boolean },
) {
  await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) =>
        sql`UPDATE integration SET ${sql.update({
          config: JSON.stringify(config),
          ...(isActive !== undefined && { is_active: isActive }),
          updated_at: PgTypes.timestamp(new Date()),
        })} WHERE id = ${id}`,
    ),
  );
}

export async function deleteIntegration(id: string) {
  await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`DELETE FROM integration WHERE id = ${id}`,
    ),
  );
}
