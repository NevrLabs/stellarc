import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { BOARD, type BoardRow } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { findAssigneeName } from "../../task/controllers/find-assignee-name";
import { findBoard } from "../queries";

async function updateBoard(
  id: string,
  name: string,
  icon: string,
  slug: string,
  description: string,
  isPublic: boolean,
  organizationId: string,
  subtaskDepthLimit?: number,
  taskStatusOrder?: string[],
  backlogStatusOrder?: string[],
  defaultAssigneeId?: string | null,
  defaultAssigneeTeamId?: string | null,
) {
  const [existingBoard] = await runSql(findBoard(id, organizationId));

  const isBoardExisting = Boolean(existingBoard);

  if (!isBoardExisting) {
    throw new HTTPException(404, {
      message:
        "Board doesn't exist or doesn't belong to the specified organization",
    });
  }

  await findAssigneeName({
    userId: defaultAssigneeId,
    teamId: defaultAssigneeTeamId,
    organizationId,
  });

  const [updatedOrganization] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<BoardRow>`UPDATE board SET ${sql.update({
        name,
        icon,
        slug,
        description,
        is_public: isPublic,
        ...(subtaskDepthLimit === undefined
          ? {}
          : { subtask_depth_limit: subtaskDepthLimit }),
        ...(taskStatusOrder === undefined
          ? {}
          : { task_status_order: PgTypes.jsonb(taskStatusOrder) }),
        ...(backlogStatusOrder === undefined
          ? {}
          : { backlog_status_order: PgTypes.jsonb(backlogStatusOrder) }),
        ...(defaultAssigneeId === undefined
          ? {}
          : { default_assignee_id: defaultAssigneeId }),
        ...(defaultAssigneeTeamId === undefined
          ? {}
          : { default_assignee_team_id: defaultAssigneeTeamId }),
      })} WHERE id = ${id} RETURNING ${sql.literal(BOARD)}`,
    ),
  );

  return updatedOrganization;
}

export default updateBoard;
