import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import ensureTaskFollowers from "./ensure-task-followers";
import { findTask } from "./find-task";

/**
 * KFL-339: follow / unfollow a ticket.
 *
 * Following is ORTHOGONAL to assignment and activity: it records an explicit,
 * durable interest so a user keeps receiving notifications for a ticket they
 * never commented on and are not assigned to. Unfollowing only removes the
 * explicit row — it can never strip someone from the assignee/participant
 * recipient sets, which are derived elsewhere.
 *
 * Idempotent on both sides: following twice is a no-op thanks to the
 * UNIQUE(task_id, user_id) constraint, and unfollowing when not following
 * succeeds silently. A double-clicked button must not 500.
 */
async function setTaskFollowing({
  taskId,
  userId,
  following,
}: {
  taskId: string;
  userId: string;
  following: boolean;
}) {
  const task = await findTask(taskId);

  if (!task) {
    throw new HTTPException(404, { message: "Task not found" });
  }

  if (following) {
    await ensureTaskFollowers({ taskId, userIds: [userId] });
  } else {
    await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql`DELETE FROM task_follower
          WHERE task_id = ${taskId} AND user_id = ${userId}`,
      ),
    );
  }

  return { taskId, following };
}

export async function isFollowingTask({
  taskId,
  userId,
}: {
  taskId: string;
  userId: string;
}) {
  const [row] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM task_follower
        WHERE task_id = ${taskId} AND user_id = ${userId} LIMIT 1`,
    ),
  );

  return Boolean(row);
}

export default setTaskFollowing;
