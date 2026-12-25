import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { getProjectTicketMemberships } from "../../project/publish-project-ticket-updates";
import { TASK, type TaskRow } from "../rows";
import { claimNumbers } from "./claim-task-numbers";
import { findTask } from "./find-task";

function isSameProjectMove(
  sourceProjectId: string,
  destinationBoardId: string,
) {
  return sourceProjectId === destinationBoardId;
}

async function resolveDestinationStatus(
  destinationBoardId: string,
  currentStatus: string,
  requestedStatus?: string,
) {
  const destinationColumns = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string; slug: string }>`SELECT id, slug FROM "column"
        WHERE board_id = ${destinationBoardId} ORDER BY position`,
    ),
  );

  if (destinationColumns.length === 0) {
    throw new HTTPException(400, {
      message: "Destination project does not have a workflow",
    });
  }

  const requestedColumn = requestedStatus
    ? destinationColumns.find((column) => column.slug === requestedStatus)
    : null;

  if (requestedStatus && !requestedColumn) {
    throw new HTTPException(400, {
      message: "Selected status is not valid for the destination project",
    });
  }

  const matchingCurrentColumn = destinationColumns.find(
    (column) => column.slug === currentStatus,
  );

  return requestedColumn ?? matchingCurrentColumn ?? destinationColumns[0];
}

async function findBoard(id: string) {
  const [board] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string; name: string; organizationId: string }>`
        SELECT id, name, organization_id AS "organizationId" FROM board
        WHERE id = ${id} LIMIT 1`,
    ),
  );
  return board;
}

async function moveTask({
  taskId,
  destinationBoardId,
  destinationStatus,
  currentUserId,
  authorize,
}: {
  taskId: string;
  destinationBoardId: string;
  destinationStatus?: string;
  currentUserId: string;
  /** Refuses who may not put this task on the destination board. */
  authorize: (destination: {
    boardId: string;
    organizationId: string;
    sameOrganization: boolean;
  }) => Promise<void>;
}) {
  const existingTask = await findTask(taskId);

  if (!existingTask) {
    throw new HTTPException(404, {
      message: "Task not found",
    });
  }

  if (isSameProjectMove(existingTask.boardId, destinationBoardId)) {
    throw new HTTPException(400, {
      message: "Task is already in that project",
    });
  }

  const [sourceProject, destinationProject] = await Promise.all([
    findBoard(existingTask.boardId),
    findBoard(destinationBoardId),
  ]);

  if (!sourceProject || !destinationProject) {
    throw new HTTPException(404, {
      message: "Board not found",
    });
  }

  await authorize({
    boardId: destinationProject.id,
    organizationId: destinationProject.organizationId,
    sameOrganization:
      sourceProject.organizationId === destinationProject.organizationId,
  });

  const changesOrganization =
    sourceProject.organizationId !== destinationProject.organizationId;

  // Capture memberships before the move. Cross-organization moves remove the
  // membership atomically instead of leaving an invalid cross-org relation;
  // same-org moves keep the membership but change its board identity.
  const memberships = await getProjectTicketMemberships(taskId);

  const resolvedColumn = await resolveDestinationStatus(
    destinationBoardId,
    existingTask.status,
    destinationStatus,
  );

  const movedTask = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      sql.withTransaction(
        Effect.gen(function* () {
          // What was checked, and what is left behind, depends on where it is.
          const [held] = yield* sql`SELECT id FROM task WHERE id = ${taskId}
            AND board_id = ${sourceProject.id} FOR UPDATE`;
          if (!held) {
            return yield* Effect.fail(
              new HTTPException(409, {
                message: "The task was moved in the meantime",
              }),
            );
          }

          const nextTaskNumber = yield* claimNumbers(destinationBoardId, 1);
          const [last] = yield* sql<{ position: number | null }>`
            SELECT max(position) AS position FROM task
            WHERE board_id = ${destinationBoardId}
              AND status = ${resolvedColumn.slug}
              AND column_id = ${resolvedColumn.id}`;

          // Nobody of the old organization stays on a task of the new one: an
          // assignee is notified of everything that happens to it.
          if (changesOrganization) {
            yield* sql`UPDATE task SET team_assignee_id = NULL,
                milestone_id = NULL,
                assignee_id = (SELECT member.user_id
                  FROM organization_member member
                  WHERE member.user_id = task.assignee_id
                    AND member.organization_id = ${destinationProject.organizationId}
                  LIMIT 1)
              WHERE id = ${taskId}`;
            yield* sql`UPDATE label
              SET organization_id = ${destinationProject.organizationId}
              WHERE task_id = ${taskId}`;
            // Nor does the old one's repository: it would write to the task, and
            // be written to. A link that somebody added by hand goes along.
            yield* sql`DELETE FROM task_repo_item_link WHERE task_id = ${taskId}`;
            yield* sql`DELETE FROM external_link
              WHERE task_id = ${taskId} AND integration_id IS NOT NULL`;
            yield* sql`DELETE FROM project_ticket USING project
              WHERE project_ticket.project_id = project.id
                AND project_ticket.task_id = ${taskId}
                AND project.organization_id <> ${destinationProject.organizationId}`;
          }

          const [updatedTask] = yield* sql<TaskRow>`UPDATE task
            SET ${sql.update({
              board_id: destinationBoardId,
              status: resolvedColumn.slug,
              column_id: resolvedColumn.id,
              number: nextTaskNumber,
              position: (last?.position ?? 0) + 1,
              updated_at: PgTypes.timestamp(new Date()),
            })} WHERE id = ${taskId} RETURNING ${sql.literal(TASK)}`;

          if (!updatedTask) {
            return yield* Effect.fail(
              new HTTPException(500, { message: "Failed to move task" }),
            );
          }

          // Who may see an image is asked of its organization.
          yield* sql`UPDATE asset SET board_id = ${destinationBoardId},
              organization_id = ${destinationProject.organizationId}
            WHERE task_id = ${taskId}`;

          return updatedTask;
        }),
      ),
    ),
  );

  await publishEvent("task.moved", {
    taskId,
    type: "moved",
    userId: currentUserId,
    fromProjectId: sourceProject.id,
    fromProjectName: sourceProject.name,
    toProjectId: destinationProject.id,
    toProjectName: destinationProject.name,
    oldStatus: existingTask.status,
    newStatus: resolvedColumn.slug,
  });

  // Refresh every Project that scoped the moved ticket (same-org board change
  // or cross-org membership removal both change the visible set).
  for (const membership of memberships) {
    await publishEvent("project.updated", {
      organizationId: membership.organizationId,
      projectId: membership.projectId,
    });
  }

  return {
    task: movedTask,
    sourceProjectId: sourceProject.id,
    destinationBoardId: destinationProject.id,
  };
}

export default moveTask;
