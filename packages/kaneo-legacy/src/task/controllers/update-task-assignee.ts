import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { TASK, type TaskRow } from "../rows";
import ensureTaskFollowers from "./ensure-task-followers";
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

  let newAssigneeName: string | undefined;
  if (userId) {
    const [member] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{ name: string }>`SELECT "user".name
          FROM organization_member
          JOIN "user" ON organization_member.user_id = "user".id
          WHERE organization_member.organization_id = ${organizationId}
            AND organization_member.user_id = ${userId}
          LIMIT 1`,
      ),
    );
    if (!member) {
      throw new HTTPException(400, {
        message: "User does not belong to the organization",
      });
    }
    newAssigneeName = member.name;
  }
  if (teamId) {
    const [team] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{ name: string }>`SELECT name FROM team
          WHERE organization_id = ${organizationId} AND id = ${teamId}
          LIMIT 1`,
      ),
    );
    if (!team) {
      throw new HTTPException(400, {
        message: "Team does not belong to the organization",
      });
    }
    newAssigneeName = team.name;
  }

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
