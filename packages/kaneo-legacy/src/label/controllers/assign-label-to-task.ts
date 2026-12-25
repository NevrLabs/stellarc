import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import {
  removeLabelFromGitea,
  syncLabelToGitea,
} from "../../plugins/gitea/utils/sync-label-to-gitea";
import {
  removeLabelFromGitHub,
  syncLabelToGitHub,
} from "../../plugins/github/utils/sync-label-to-github";
import {
  findLabel,
  findTask,
  requireEditableTask,
  setLabelTask,
} from "../queries";

async function assignLabelToTask(id: string, taskId: string, userId: string) {
  const [label] = await runSql(findLabel(id));

  if (!label) {
    throw new HTTPException(404, {
      message: "Label not found",
    });
  }

  const [task] = await runSql(findTask(taskId));

  if (!task) {
    throw new HTTPException(404, {
      message: "Task not found",
    });
  }

  if (label.organizationId && label.organizationId !== task.organizationId) {
    throw new HTTPException(400, {
      message: "Label and task must belong to the same organization",
    });
  }

  await requireEditableTask(taskId, userId);
  if (label.taskId && label.taskId !== taskId) {
    await requireEditableTask(label.taskId, userId);
  }

  const [updatedLabel] = await runSql(setLabelTask(id, taskId));

  if (!updatedLabel) {
    throw new HTTPException(500, {
      message: "Failed to attach label to task",
    });
  }

  if (label.taskId && label.taskId !== taskId) {
    removeLabelFromGitHub(label.taskId, label.name).catch((error) => {
      console.error("Failed to remove label from GitHub:", error);
    });
    removeLabelFromGitea(label.taskId, label.name).catch((error) => {
      console.error("Failed to remove label from Gitea:", error);
    });
  }

  syncLabelToGitHub(taskId, updatedLabel.name, updatedLabel.color).catch(
    (error) => {
      console.error("Failed to sync label to GitHub:", error);
    },
  );
  syncLabelToGitea(taskId, updatedLabel.name, updatedLabel.color).catch(
    (error) => {
      console.error("Failed to sync label to Gitea:", error);
    },
  );

  await publishEvent("task.label_assigned", {
    label: updatedLabel,
    task,
    boardId: task.boardId,
    taskId: task.id,
    userId,
    type: "label_assigned",
  });

  return updatedLabel;
}

export default assignLabelToTask;
