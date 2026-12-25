import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { LABEL, type LabelRow, now } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { findLabel, labelsOnBoards, requireEditableTask } from "../queries";

async function updateLabel(
  id: string,
  name: string,
  color: string,
  userId: string,
) {
  const [current] = await runSql(findLabel(id));
  if (current?.taskId) await requireEditableTask(current.taskId, userId);
  const copies =
    current && !current.taskId && current.organizationId
      ? (
          await labelsOnBoards(
            current.organizationId,
            userId,
            "edit",
            current.name,
          )
        ).flatMap((label) => (label.taskId ? [label.id] : []))
      : [];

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

          // An organization's label takes its copies along, on the tasks whose
          // board the user may edit.
          if (copies.length > 0) {
            yield* sql`UPDATE label
              SET name = ${name}, color = ${color}, updated_at = ${now()}
              WHERE id IN ${sql.in(copies)} AND name = ${label.name}
                AND task_id IS NOT NULL`;
          }

          return updatedLabel;
        }),
      );
    }),
  );
}

export default updateLabel;
