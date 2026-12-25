import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import { deleteS3Keys, getTaskAssetKeys } from "../../storage/cleanup-assets";

export const DEFAULT_TRASH_RETENTION_DAYS = 30;

type PurgeOptions = {
  /** Restrict the purge to a single organization. */
  organizationId?: string;
  /** Override "now" - used by tests. */
  now?: Date;
};

function cutoffFor(now: Date, retentionDays: number) {
  return new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
}

/**
 * Hard-deletes trashed tasks whose `deletedAt` is older than the owning
 * organization's `trash_retention_days`.
 *
 * Exported as a plain function on purpose: no cron/scheduler wiring here, the
 * caller decides when to run it.
 */
export async function purgeTrashedTasks(options: PurgeOptions = {}) {
  const now = options.now ?? new Date();

  const orgRows = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string; retentionDays: number }>`
        SELECT id, COALESCE(trash_retention_days,
            ${DEFAULT_TRASH_RETENTION_DAYS}) AS "retentionDays"
        FROM organization
        ${options.organizationId ? sql`WHERE id = ${options.organizationId}` : sql``}`,
    ),
  );

  let purgedCount = 0;
  const purgedTaskIds: string[] = [];

  for (const org of orgRows) {
    const retentionDays =
      org.retentionDays > 0 ? org.retentionDays : DEFAULT_TRASH_RETENTION_DAYS;
    const cutoff = cutoffFor(now, retentionDays);

    const expired = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{ id: string }>`SELECT task.id FROM task
          JOIN board ON task.board_id = board.id
          WHERE board.organization_id = ${org.id}
            AND task.deleted_at IS NOT NULL
            AND task.deleted_at < ${PgTypes.timestamp(cutoff)}`,
      ),
    );

    for (const task of expired) {
      const assetKeys = await getTaskAssetKeys(task.id);

      const [deleted] = await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql`DELETE FROM task
            WHERE id = ${task.id} AND deleted_at IS NOT NULL RETURNING id`,
        ),
      );

      if (deleted) {
        purgedCount += 1;
        purgedTaskIds.push(task.id);
        if (assetKeys.length > 0) {
          deleteS3Keys(assetKeys).catch(() => {});
        }
      }
    }
  }

  return { purgedCount, purgedTaskIds };
}
