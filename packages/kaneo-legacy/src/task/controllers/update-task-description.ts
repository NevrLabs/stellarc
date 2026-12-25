import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import createNotification from "../../notification/controllers/create-notification";
import { deleteOrphanedAssets } from "../../storage/cleanup-assets";
import { parseMentionIds } from "../../utils/parse-mentions";
import { TASK, type TaskRow } from "../rows";
import { appendDescriptionRevision } from "../utils/description-history";
import ensureTaskFollowers from "./ensure-task-followers";
import { findTask } from "./find-task";
import { findMentionedMembers } from "./notify-description-mentions";

async function updateTaskDescription({
  id,
  description,
  currentUserId,
  organizationId,
}: {
  id: string;
  description: string;
  currentUserId: string;
  organizationId: string;
}) {
  const existingTask = await findTask(id);

  if (!existingTask) {
    throw new HTTPException(404, {
      message: "Task not found",
    });
  }

  const descriptionHistory =
    existingTask.description === description
      ? existingTask.descriptionHistory
      : appendDescriptionRevision(existingTask.descriptionHistory, {
          content: existingTask.description,
          editedAt: new Date().toISOString(),
          userId: currentUserId,
        });
  const [updatedTask] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskRow>`UPDATE task SET ${sql.update({
        description,
        description_history: PgTypes.jsonb(descriptionHistory),
        updated_at: PgTypes.timestamp(new Date()),
      })} WHERE id = ${id} RETURNING ${sql.literal(TASK)}`,
    ),
  );

  if (!updatedTask) {
    throw new HTTPException(500, {
      message: "Failed to update task description",
    });
  }

  await publishEvent("task.description_changed", {
    taskId: updatedTask.id,
    boardId: updatedTask.boardId,
    userId: currentUserId,
    oldDescription: existingTask.description,
    newDescription: description,
    type: "description_changed",
  });

  deleteOrphanedAssets(existingTask.description, description, {
    taskId: id,
  }).catch(() => {});

  // Notify members newly @mentioned by this edit (skip ones already mentioned
  // in the previous description, and the editor themselves).
  const alreadyMentioned = new Set(parseMentionIds(existingTask.description));
  const newlyMentioned = (
    await findMentionedMembers(description, organizationId)
  ).filter(
    (mentionedId) =>
      mentionedId !== currentUserId && !alreadyMentioned.has(mentionedId),
  );

  if (newlyMentioned.length > 0) {
    await ensureTaskFollowers({
      taskId: updatedTask.id,
      userIds: newlyMentioned,
    });
    const [editor] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{ name: string }>`SELECT name FROM "user"
          WHERE id = ${currentUserId}`,
      ),
    );

    for (const mentionedId of newlyMentioned) {
      await createNotification({
        userId: mentionedId,
        type: "task_mention",
        eventData: {
          taskTitle: updatedTask.title,
          mentionerName: editor?.name ?? null,
        },
        resourceId: updatedTask.id,
        resourceType: "task",
      });
    }
  }

  return updatedTask;
}

export default updateTaskDescription;
