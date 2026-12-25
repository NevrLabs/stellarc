import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import {
  Access,
  CurrentUser,
  privilegeAllows,
} from "../../../kaneo/src/kernel";
import { decided } from "../utils/decided";

const refuse = (message: string) =>
  Effect.fail(new HTTPException(404, { message }));

/**
 * The project's organization, if the ticket is of the same one and the user may
 * edit its board. All of it is read in the caller's transaction. Denials are 404
 * (never 403), so the caller cannot probe which tasks and boards exist.
 */
export const requireTicketAccess = Effect.fnUntraced(function* (
  projectId: string,
  taskId: string,
  userId: string,
) {
  const sql = yield* SqlClient;
  const [project] = yield* decided(
    Schema.Struct({ organizationId: Schema.String }),
    sql`SELECT organization_id AS "organizationId" FROM project
      WHERE id = ${projectId} LIMIT 1`,
  );
  if (!project) return yield* refuse("Project not found");

  const [task] = yield* decided(
    Schema.Struct({ boardId: Schema.String, organizationId: Schema.String }),
    sql`SELECT task.board_id AS "boardId",
        board.organization_id AS "organizationId"
      FROM task JOIN board ON task.board_id = board.id
      WHERE task.id = ${taskId} LIMIT 1`,
  );
  if (!task) return yield* refuse("Task not found");

  const [user] = yield* decided(
    Schema.Struct({ role: Schema.NullOr(Schema.String) }),
    sql`SELECT role FROM "user" WHERE id = ${userId} LIMIT 1`,
  );
  const access = yield* Access.make;
  const privilege = yield* access
    .boardPrivilege(task.organizationId, task.boardId)
    .pipe(
      Effect.provideService(CurrentUser, {
        userId,
        userRole: user?.role ?? null,
        apiKey: null,
      }),
    );
  if (!privilegeAllows(privilege, "edit"))
    return yield* refuse("Task not found");

  // The database cannot prove same-organization; the task reaches its org
  // through its board, so the proof is explicit here.
  if (project.organizationId !== task.organizationId)
    return yield* refuse("Task not found");

  return project.organizationId;
});

/** A project's milestone; another project's is as good as none. */
export const requireMilestone = Effect.fnUntraced(function* (
  projectId: string,
  milestoneId: string,
) {
  const sql = yield* SqlClient;
  const [milestone] = yield* sql`SELECT id FROM project_milestone
    WHERE id = ${milestoneId} AND project_id = ${projectId} LIMIT 1`;
  if (!milestone) return yield* refuse("Project not found");
});
