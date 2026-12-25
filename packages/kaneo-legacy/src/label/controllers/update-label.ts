import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { LABEL, type LabelRow, now } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { findLabel, requireEditableTask } from "../queries";

async function updateLabel(
  id: string,
  name: string,
  color: string,
  userId: string,
) {
  const [current] = await runSql(findLabel(id));
  if (current?.taskId) await requireEditableTask(current.taskId, userId);

  return runSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const [label] = yield* findLabel(id);

          if (!label) {
            return yield* Effect.fail(
              new HTTPException(404, { message: "Label not found" }),
            );
          }

          const [updatedLabel] = yield* sql<LabelRow>`UPDATE label
            SET name = ${name}, color = ${color}, updated_at = ${now()}
            WHERE id = ${id} RETURNING ${sql.literal(LABEL)}`;

          // If this is a organization-level label, cascade the changes to all
          // task-level copies so existing label assignments reflect the new color/name
          if (!label.taskId && label.organizationId) {
            yield* sql`UPDATE label
              SET name = ${name}, color = ${color}, updated_at = ${now()}
              WHERE organization_id = ${label.organizationId}
                AND name = ${label.name} AND task_id IS NOT NULL`;
          }

          return updatedLabel;
        }),
      );
    }),
  );
}

export default updateLabel;
