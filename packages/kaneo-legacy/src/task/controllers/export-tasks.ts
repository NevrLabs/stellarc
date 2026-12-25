import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";

async function exportTasks(boardId: string) {
  const [board] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        name: string;
        slug: string;
        description: string | null;
      }>`SELECT name, slug, description FROM board
        WHERE id = ${boardId} LIMIT 1`,
    ),
  );

  if (!board) {
    throw new HTTPException(404, {
      message: "Board not found",
    });
  }

  const tasks = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        title: string;
        description: string | null;
        status: string;
        priority: string | null;
        startDate: Date | null;
        dueDate: Date | null;
        userId: string | null;
      }>`SELECT title, description, status, priority,
          start_date AS "startDate", due_date AS "dueDate",
          assignee_id AS "userId"
        FROM task
        WHERE board_id = ${boardId} AND deleted_at IS NULL
        ORDER BY position`,
    ),
  );

  return {
    board: {
      name: board.name,
      slug: board.slug,
      description: board.description,
      exportedAt: new Date().toISOString(),
    },
    tasks: tasks.map((task) => ({
      title: task.title,
      description: task.description || "",
      status: task.status,
      priority: task.priority || "low",
      dueDate: task.dueDate ? new Date(task.dueDate).toISOString() : null,
      startDate: task.startDate ? new Date(task.startDate).toISOString() : null,
      userId: task.userId || null,
    })),
  };
}

export default exportTasks;
