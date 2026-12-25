import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { TASK, type TaskRow } from "../rows";
import ensureTaskFollowers from "./ensure-task-followers";
import { findAssigneeName } from "./find-assignee-name";
import { findTask } from "./find-task";

async function updateTaskAssignee({
  id,
  userId,
  teamId,
  currentUserId,
  organizationId,
}: {
  id: string;
  userId: string | null;
  teamId: string | null;
  currentUserId: string;
  organizationId: string;
}) {
  if (userId && teamId) {
    throw new HTTPException(400, {
      message: "A task can only be assigned to one user or team",
    });
  }

  const existingTask = await findTask(id);
  if (!existingTask)
    throw new HTTPException(404, { message: "Task not found" });

  const newAssigneeName = await findAssigneeName({
    userId,
    teamId,
    organizationId,
  });

  if (existingTask.userId === userId && existingTask.teamId === teamId) {
    return existingTask;
  }

  const [updatedTask] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskRow>`UPDATE task SET ${sql.update({
        assignee_id: userId,
        team_assignee_id: teamId,
        updated_at: PgTypes.timestamp(new Date()),
      })} WHERE id = ${id} RETURNING ${sql.literal(TASK)}`,
    ),
  );
  if (!updatedTask) {
    throw new HTTPException(500, { message: "Failed to update task assignee" });
  }

  if (userId) {
    await ensureTaskFollowers({ taskId: updatedTask.id, userIds: [userId] });
  }

  if (!userId && !teamId) {
    await publishEvent("task.unassigned", {
      taskId: updatedTask.id,
      boardId: updatedTask.boardId,
      userId: currentUserId,
      title: updatedTask.title,
      type: "unassigned",
    });
    return updatedTask;
  }

  await publishEvent("task.assignee_changed", {
    taskId: updatedTask.id,
    boardId: updatedTask.boardId,
    userId: currentUserId,
    oldAssignee: existingTask.userId ?? existingTask.teamId,
    newAssignee: newAssigneeName,
    newAssigneeId: userId ?? teamId,
    title: updatedTask.title,
    type: "assignee_changed",
  });
  return updatedTask;
}

export default updateTaskAssignee;
