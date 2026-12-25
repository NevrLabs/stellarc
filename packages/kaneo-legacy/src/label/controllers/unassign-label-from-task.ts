import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { removeLabelFromGitHub } from "../../plugins/github/utils/sync-label-to-github";
import { findLabel, findTask, setLabelTask } from "../queries";

async function unassignLabelFromTask(id: string, userId: string) {
  const [label] = await runSql(findLabel(id));

  if (!label) {
    throw new HTTPException(404, {
      message: "Label not found",
    });
  }

  if (!label.taskId) {
    throw new HTTPException(400, {
      message: "Label is not assigned to a task",
    });
  }

  const [task] = await runSql(findTask(label.taskId));

  if (!task) {
    throw new HTTPException(404, {
      message: "Task not found",
    });
  }

  const [updatedLabel] = await runSql(setLabelTask(id, null));

  if (!updatedLabel) {
    throw new HTTPException(500, {
      message: "Failed to detach label from task",
    });
  }

  if (label.taskId) {
    removeLabelFromGitHub(label.taskId, label.name).catch((error) => {
      console.error("Failed to remove label from GitHub:", error);
    });
  }

  await publishEvent("task.label_unassigned", {
    label: updatedLabel,
    task,
    boardId: task.boardId,
    taskId: label.taskId,
    userId,
    type: "label_unassigned",
  });

  return updatedLabel;
}

export default unassignLabelFromTask;
