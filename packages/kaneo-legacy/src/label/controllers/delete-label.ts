import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { removeLabelFromGitea } from "../../plugins/gitea/utils/sync-label-to-gitea";
import { removeLabelFromGitHub } from "../../plugins/github/utils/sync-label-to-github";
import {
  findLabel,
  labelsOnBoards,
  removeLabel,
  requireEditableTask,
} from "../queries";

async function deleteLabel(id: string, userId: string) {
  const [label] = await runSql(findLabel(id));

  if (!label) {
    throw new HTTPException(404, {
      message: "Label not found",
    });
  }

  if (label.taskId) {
    // Task-level label: fetch task, delete with event + GitHub sync
    const task = await requireEditableTask(label.taskId, userId);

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

  // An organization's label takes its copies along, on the tasks whose board
  // the user may edit. Asked first: events and providers need the rows.
  const copies = label.organizationId
    ? await labelsOnBoards(label.organizationId, userId, "edit", label.name)
    : [];
  const affectedLabels = copies.flatMap(({ taskId, boardId, ...rest }) =>
    taskId && boardId ? [{ ...rest, taskId, boardId }] : [],
  );
  const [deletedLabel] = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      sql.withTransaction(
        Effect.tap(
          removeLabel(id),
          () => sql`DELETE FROM label
            WHERE id = ANY(${affectedLabels.map((copy) => copy.id)})
              AND task_id IS NOT NULL`,
        ),
      ),
    ),
  );

  if (!deletedLabel) {
    throw new HTTPException(404, {
      message: "Label not found",
    });
  }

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
