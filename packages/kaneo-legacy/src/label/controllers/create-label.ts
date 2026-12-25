import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { LABEL, type LabelRow } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { syncLabelToGitea } from "../../plugins/gitea/utils/sync-label-to-gitea";
import { syncLabelToGitHub } from "../../plugins/github/utils/sync-label-to-github";
import { findTask } from "../queries";

async function createLabel(
  name: string,
  color: string,
  taskId: string | undefined,
  organizationId: string,
  userId: string,
) {
  if (taskId) {
    const [task] = await runSql(findTask(taskId));

    if (!task) {
      throw new HTTPException(404, {
        message: "Task not found",
      });
    }

    if (task.organizationId !== organizationId) {
      throw new HTTPException(404, {
        message: "Task not found",
      });
    }

    const [inserted] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<LabelRow>`INSERT INTO label
          (id, name, color, task_id, organization_id)
          VALUES (${createId()}, ${name}, ${color}, ${taskId},
            ${task.organizationId})
          ON CONFLICT (task_id, name) DO NOTHING
          RETURNING ${sql.literal(LABEL)}`,
      ),
    );

    const label =
      inserted ??
      (
        await runSql(
          Effect.flatMap(
            SqlClient,
            (sql) => sql<LabelRow>`SELECT ${sql.literal(LABEL)} FROM label
              WHERE task_id = ${taskId} AND name = ${name} LIMIT 1`,
          ),
        )
      )[0];

    if (!label) {
      throw new Error("Failed to create or resolve label");
    }

    if (inserted) {
      syncLabelToGitHub(taskId, name, color).catch((error) => {
        console.error("Failed to sync label to GitHub:", error);
      });
      syncLabelToGitea(taskId, name, color).catch((error) => {
        console.error("Failed to sync label to Gitea:", error);
      });

      await publishEvent("task.label_created", {
        boardId: task.boardId,
        taskId: task.id,
        userId: userId,
        type: "label_created",
      });
    }
    return label;
  }

  const [inserted] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<LabelRow>`INSERT INTO label
        (id, name, color, organization_id)
        VALUES (${createId()}, ${name}, ${color}, ${organizationId})
        ON CONFLICT (organization_id, name) WHERE task_id IS NULL DO NOTHING
        RETURNING ${sql.literal(LABEL)}`,
    ),
  );

  const label =
    inserted ??
    (
      await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql<LabelRow>`SELECT ${sql.literal(LABEL)} FROM label
            WHERE organization_id = ${organizationId} AND name = ${name}
              AND task_id IS NULL LIMIT 1`,
        ),
      )
    )[0];

  if (!label) {
    throw new Error("Failed to create or resolve label");
  }

  return label;
}

export default createLabel;
