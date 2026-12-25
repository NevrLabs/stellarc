import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { LABEL, type LabelRow } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { removeLabelFromGitea } from "../../plugins/gitea/utils/sync-label-to-gitea";
import { removeLabelFromGitHub } from "../../plugins/github/utils/sync-label-to-github";
import { findLabel, findTask, removeLabel } from "../queries";

async function deleteLabel(id: string, userId: string) {
  const [label] = await runSql(findLabel(id));

  if (!label) {
    throw new HTTPException(404, {
      message: "Label not found",
    });
  }

  if (label.taskId) {
    // Task-level label: fetch task, delete with event + GitHub sync
    const [task] = await runSql(findTask(label.taskId));

    if (!task) {
      throw new HTTPException(404, {
        message: "Task not found",
      });
    }

    const [deletedLabel] = await runSql(removeLabel(id));

    if (!deletedLabel) {
      throw new HTTPException(404, {
        message: "Label not found",
      });
    }

    if (deletedLabel.taskId) {
      removeLabelFromGitHub(deletedLabel.taskId, deletedLabel.name).catch(
        (error) => {
          console.error("Failed to remove label from GitHub:", error);
        },
      );
    }

    await publishEvent("task.label_deleted", {
      label: deletedLabel,
      task,
      boardId: task.boardId,
      taskId: task.id,
      userId,
      type: "label_deleted",
    });

    return deletedLabel;
  }

  // Organization-level label: delete the label and cascade to all task-level copies
  const [deletedLabel] = await runSql(removeLabel(id));

  if (!deletedLabel) {
    throw new HTTPException(404, {
      message: "Label not found",
    });
  }

  // Capture affected task-level labels before cascading so we have data
  // for events and provider sync
  const affectedLabels = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<LabelRow & { taskId: string; boardId: string }>`
        SELECT ${sql.literal(LABEL)}, task.board_id AS "boardId"
        FROM label JOIN task ON label.task_id = task.id
        WHERE label.organization_id = ${label.organizationId}
          AND label.name = ${label.name}`,
    ),
  );

  // Cascade: delete all task-level copies of this label so existing tasks lose it
  await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`DELETE FROM label
        WHERE organization_id = ${label.organizationId}
          AND name = ${label.name} AND task_id IS NOT NULL`,
    ),
  );

  // Emit events and sync providers for each affected task
  for (const { boardId, ...l } of affectedLabels) {
    const { taskId } = l;
    removeLabelFromGitHub(taskId, l.name).catch((error) => {
      console.error("Failed to remove label from GitHub:", error);
    });
    removeLabelFromGitea(taskId, l.name).catch((error) => {
      console.error("Failed to remove label from Gitea:", error);
    });

    await publishEvent("task.label_deleted", {
      label: l,
      task: { id: taskId, boardId },
      boardId,
      taskId,
      userId,
      type: "label_deleted",
    });
  }

  return deletedLabel;
}

export default deleteLabel;
