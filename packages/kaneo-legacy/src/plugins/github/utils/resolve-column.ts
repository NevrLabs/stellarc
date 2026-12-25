import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../../database/effect-sql";

export async function resolveTargetStatus(
  boardId: string,
  eventType: string,
  fallbackStatus: string,
): Promise<string> {
  const [boardColumns, [rule]] = await runSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return [
        yield* sql<{ id: string; slug: string }>`SELECT id, slug FROM "column"
          WHERE board_id = ${boardId} ORDER BY position`,
        yield* sql<{ columnId: string }>`SELECT column_id AS "columnId"
          FROM workflow_rule
          WHERE board_id = ${boardId} AND integration_type = 'github'
            AND event_type = ${eventType}
          LIMIT 1`,
      ] as const;
    }),
  );

  if (boardColumns.length === 0) {
    return fallbackStatus;
  }

  if (rule) {
    const mappedColumn = boardColumns.find(
      (column) => column.id === rule.columnId,
    );
    if (mappedColumn) {
      return mappedColumn.slug;
    }
  }

  const fallbackColumn = boardColumns.find(
    (column) => column.slug === fallbackStatus,
  );
  if (fallbackColumn) {
    return fallbackColumn.slug;
  }

  return boardColumns[0]?.slug ?? fallbackStatus;
}
