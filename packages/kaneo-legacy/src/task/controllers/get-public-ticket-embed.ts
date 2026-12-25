import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";

export default async function getPublicTicketEmbed(taskId: string) {
  const [task] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        number: number | null;
        title: string;
        boardSlug: string;
        isPublic: boolean | null;
        organizationName: string;
      }>`SELECT task.number, task.title, board.slug AS "boardSlug",
          board.is_public AS "isPublic",
          organization.name AS "organizationName"
        FROM task
        JOIN board ON board.id = task.board_id
        JOIN organization ON organization.id = board.organization_id
        WHERE task.id = ${taskId} AND task.deleted_at IS NULL LIMIT 1`,
    ),
  );

  // This endpoint is deliberately unauthenticated. Treat a private-board ticket
  // and one in the trash exactly like a missing ticket so its existence is not disclosed.
  if (!task || task.isPublic !== true) {
    throw new HTTPException(404, { message: "Ticket not found" });
  }

  return {
    ticketKey: `${task.boardSlug.toUpperCase()}-${task.number}`,
    title: task.title,
    organizationName: task.organizationName,
  };
}
