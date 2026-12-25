import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../database/effect-sql";
import { getResourcePrivilege, privilegeAllows } from "../resource-access";
import { validateOrganizationAccess } from "../utils/validate-organization-access";

/** Membership, and for an agent's key the organization it was made for. */
export async function mayEnter(
  userId: string,
  organizationId: string,
  apiKeyId?: string,
) {
  try {
    await validateOrganizationAccess(userId, organizationId, apiKeyId);
    return true;
  } catch (error) {
    if (error instanceof HTTPException) return false;
    throw error;
  }
}

type Board = { id: string; organizationId: string };

const boardOf = {
  type: (id: string) =>
    Effect.flatMap(
      SqlClient,
      (sql) => sql<Board>`
        SELECT board.id, board.organization_id AS "organizationId"
        FROM flag_type JOIN board ON flag_type.board_id = board.id
        WHERE flag_type.id = ${id} LIMIT 1`,
    ),
  flag: (id: string) =>
    Effect.flatMap(
      SqlClient,
      (sql) => sql<Board>`
        SELECT board.id, board.organization_id AS "organizationId"
        FROM task_flag JOIN task ON task_flag.task_id = task.id
          JOIN board ON task.board_id = board.id
        WHERE task_flag.id = ${id} LIMIT 1`,
    ),
};

/**
 * For the routes that name a flag or a flag type and no board: the caller must
 * be allowed to edit its board, as for creating one. A refusal is the answer
 * for an id that does not exist.
 */
export const requireBoardEdit =
  (kind: keyof typeof boardOf) => async (c: Context, next: Next) => {
    const refusal = new HTTPException(404, {
      message: kind === "type" ? "Flag type not found" : "Flag not found",
    });
    const userId = c.get("userId");
    const [board] = await runSql(boardOf[kind](c.req.param("id") ?? ""));
    if (!board) throw refusal;

    if (!(await mayEnter(userId, board.organizationId, c.get("apiKey")?.id)))
      throw refusal;

    const privilege = await getResourcePrivilege({
      organizationId: board.organizationId,
      resourceType: "board",
      resourceId: board.id,
      userId,
    });
    if (!privilegeAllows(privilege, "edit")) throw refusal;

    c.set("organizationId", board.organizationId);

    return next();
  };
