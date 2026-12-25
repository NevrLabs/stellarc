import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { TASK, type TaskRow } from "../rows";
import { assertValidTaskStatus } from "../validate-task-fields";
import { claimNumbers } from "./claim-task-numbers";
import ensureTaskFollowers from "./ensure-task-followers";
import { findAssigneeName } from "./find-assignee-name";
import { findColumnId } from "./find-task";
import {
  findMentionedMembers,
  notifyDescriptionMentions,
} from "./notify-description-mentions";

async function createTask({
  boardId,
  currentUserId,
  userId,
  teamId,
  title,
  status,
  startDate,
  dueDate,
  description,
  priority,
}: {
  boardId: string;
  currentUserId: string;
  userId?: string;
  teamId?: string;
  title: string;
  status: string;
  startDate?: Date;
  dueDate?: Date;
  description?: string;
  priority?: string;
}) {
  const resolvedStatus = status || "to-do";
  const resolvedPriority = priority || "no-priority";

  await assertValidTaskStatus(resolvedStatus, boardId);

  const [board] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        organizationId: string;
        defaultAssigneeId: string | null;
        defaultAssigneeTeamId: string | null;
      }>`SELECT organization_id AS "organizationId",
          default_assignee_id AS "defaultAssigneeId",
          default_assignee_team_id AS "defaultAssigneeTeamId"
        FROM board WHERE id = ${boardId} LIMIT 1`,
    ),
  );
  if (!board) {
    throw new HTTPException(404, { message: "Board not found" });
  }

  await findAssigneeName({
    userId,
    teamId,
    organizationId: board.organizationId,
  });

  // Resolve the board's default assignee when the caller didn't pass one.
  // An explicit userId or teamId always wins; only absent values inherit.
  let effectiveUserId = userId;
  let effectiveTeamId = teamId;
  if (!effectiveUserId && !effectiveTeamId) {
    effectiveUserId = board.defaultAssigneeId ?? undefined;
    effectiveTeamId = board.defaultAssigneeTeamId ?? undefined;
  }

  const [assignee] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ name: string }>`SELECT name FROM "user"
        WHERE id = ${effectiveUserId ?? ""}`,
    ),
  );

  const columnId = await findColumnId(boardId, resolvedStatus);

  const [maxPositionResult] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ maxPosition: number | null }>`
        SELECT max(position) AS "maxPosition" FROM task
        WHERE board_id = ${boardId} AND ${
          columnId
            ? sql`column_id = ${columnId}`
            : sql`status = ${resolvedStatus}`
        }`,
    ),
  );

  const nextPosition = (maxPositionResult?.maxPosition ?? 0) + 1;

  const [createdTask] = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const taskNumber = yield* claimNumbers(boardId, 1);
          return yield* sql<TaskRow>`INSERT INTO task ${sql.insert({
            id: createId(),
            board_id: boardId,
            assignee_id: effectiveUserId || null,
            team_assignee_id: effectiveTeamId || null,
            title: title || "",
            status: resolvedStatus,
            column_id: columnId,
            start_date: startDate?.toISOString() ?? null,
            due_date: dueDate?.toISOString() ?? null,
            description: description || "",
            priority: resolvedPriority,
            number: taskNumber,
            position: nextPosition,
          })} RETURNING ${sql.literal(TASK)}`;
        }),
      ),
    ),
  );

  if (!createdTask) {
    throw new HTTPException(500, {
      message: "Failed to create task",
    });
  }

  /*
    Mentioning someone while WRITING a new ticket previously notified nobody:
    this path never looked at the description, while editing that same
    description afterwards did. Same helper as the edit path so the two cannot
    drift again.
  */
  const mentionedIds = await findMentionedMembers(
    createdTask.description,
    board.organizationId,
  );
  await ensureTaskFollowers({
    taskId: createdTask.id,
    userIds: [currentUserId, effectiveUserId, ...mentionedIds],
  });
  if (mentionedIds.length > 0) {
    const [creator] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{ name: string }>`SELECT name FROM "user"
          WHERE id = ${currentUserId} LIMIT 1`,
      ),
    );
    await notifyDescriptionMentions({
      description: createdTask.description,
      actorId: currentUserId,
      taskId: createdTask.id,
      taskTitle: createdTask.title,
      actorName: creator?.name ?? null,
      boardId: createdTask.boardId,
      organizationId: board.organizationId,
    });
  }

  await publishEvent("task.created", {
    ...createdTask,
    taskId: createdTask.id,
    userId: createdTask.userId ?? "",
    currentUserId: currentUserId,
    type: "created",
    content: null,
  });

  return {
    ...createdTask,
    assigneeName: assignee?.name,
  };
}

export default createTask;
