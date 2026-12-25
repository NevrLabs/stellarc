import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../database/effect-sql";
import { getResourcePrivilege, privilegeAllows } from "../resource-access";
import { validateOrganizationAccess } from "./validate-organization-access";

type OrganizationIdSource =
  | { type: "query"; key: string }
  | { type: "body"; key: string }
  | { type: "param"; key: string }
  | {
      type: "lookup";
      resource:
        | "board"
        | "task"
        | "label"
        | "timeEntry"
        | "activity"
        | "comment"
        | "column"
        | "workflowRule"
        | "project";
      idKey: string;
    };

type OrganizationAccessMiddlewareConfig = {
  sources: OrganizationIdSource[];
};

async function readJsonObjectBody(
  c: Context,
): Promise<Record<string, unknown>> {
  const raw = (await c.req.json().catch(() => ({}))) || {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {};
  }
  return raw as Record<string, unknown>;
}

/** The id in the path, else the one in the query or the body. Two that differ
 * are refused: the handler could act on the one that was not checked. */
function requestedId(
  c: Context,
  body: Record<string, unknown>,
  key: string,
): string | null {
  const inPath = c.req.param(key);
  if (inPath) return inPath;
  const inQuery = c.req.query(key) || null;
  const value = body[key];
  const inBody = typeof value === "string" ? value : null;
  if (inQuery && inBody && inQuery !== inBody) {
    throw new HTTPException(400, {
      message: `${key} differs between the query and the body`,
    });
  }
  return inQuery || inBody;
}

export function organizationAccessMiddleware(
  config: OrganizationAccessMiddlewareConfig,
) {
  return async (c: Context, next: Next) => {
    const userId = c.get("userId");

    if (!userId) {
      throw new HTTPException(401, { message: "Unauthorized" });
    }

    let organizationId: string | null = null;

    for (const source of config.sources) {
      if (source.type === "query") {
        organizationId = c.req.query(source.key) || null;
      } else if (source.type === "body") {
        const body = await readJsonObjectBody(c);
        organizationId =
          typeof body[source.key] === "string" ? body[source.key] : null;
      } else if (source.type === "param") {
        organizationId = c.req.param(source.key) || null;
      } else if (source.type === "lookup") {
        const body = await readJsonObjectBody(c);
        const id = requestedId(c, body, source.idKey);
        if (id) {
          organizationId = await lookupOrganizationId(source.resource, id);
        }
      }

      if (organizationId) {
        break;
      }
    }

    if (!organizationId) {
      // Project routes must not leak existence: an unresolvable project id
      // yields the same 404 a hidden or foreign project yields (KFL-370).
      if (
        config.sources.some(
          (source) => source.type === "lookup" && source.resource === "project",
        )
      ) {
        throw new HTTPException(404, { message: "Project not found" });
      }
      throw new HTTPException(400, {
        message: "Organization ID could not be determined",
      });
    }

    const apiKey = c.get("apiKey");
    const apiKeyId = apiKey?.id;

    try {
      await validateOrganizationAccess(userId, organizationId, apiKeyId);
    } catch (error) {
      // Cross-organization access to a project route is indistinguishable
      // from a missing project: identical non-leaking 404 (KFL-370).
      if (
        error instanceof HTTPException &&
        error.status === 403 &&
        config.sources.some(
          (source) => source.type === "lookup" && source.resource === "project",
        )
      ) {
        throw new HTTPException(404, { message: "Project not found" });
      }
      throw error;
    }

    // #366: the guarded lookup resource belongs to exactly one resource
    // family (board or project) today; each family maps to its own
    // resourceType/id resolver so the privilege check runs against the right
    // resource regardless of which family the caller is guarding.
    type BoardFamilySource = {
      type: "lookup";
      resource: Exclude<
        Extract<OrganizationIdSource, { type: "lookup" }>["resource"],
        "label" | "project"
      >;
      idKey: string;
    };
    const guardedSource = config.sources.find(
      (source): source is BoardFamilySource =>
        source.type === "lookup" &&
        source.resource !== "label" &&
        source.resource !== "project",
    );
    const projectSource = config.sources.find(
      (source) => source.type === "lookup" && source.resource === "project",
    );
    const boardSource = guardedSource;
    if (boardSource?.type === "lookup") {
      const body = await readJsonObjectBody(c);
      const resourceId = requestedId(c, body, boardSource.idKey);
      if (resourceId) {
        const boardId = await lookupBoardId(boardSource.resource, resourceId);
        if (!boardId) {
          throw new HTTPException(404, { message: "Resource not found" });
        }
        const privilege = await getResourcePrivilege({
          organizationId,
          resourceType: "board",
          resourceId: boardId,
          userId,
        });
        const required = c.req.method === "GET" ? "view" : "edit";
        if (!privilegeAllows(privilege, required)) {
          throw new HTTPException(404, { message: "Board not found" });
        }
      }
    }
    if (projectSource?.type === "lookup") {
      const body = await readJsonObjectBody(c);
      const resourceId = requestedId(c, body, projectSource.idKey);
      if (resourceId) {
        const [project] = await runSql(
          Effect.flatMap(
            SqlClient,
            (sql) => sql<{ id: string }>`SELECT id FROM project
              WHERE id = ${resourceId} AND organization_id = ${organizationId}
              LIMIT 1`,
          ),
        );
        if (!project) {
          throw new HTTPException(404, { message: "Project not found" });
        }
        const privilege = await getResourcePrivilege({
          organizationId,
          resourceType: "project",
          resourceId: project.id,
          userId,
        });
        const required = c.req.method === "GET" ? "view" : "edit";
        if (!privilegeAllows(privilege, required)) {
          throw new HTTPException(404, { message: "Project not found" });
        }
      }
    }

    c.set("organizationId", organizationId);

    return next();
  };
}

async function lookupOrganizationId(
  resource:
    | "board"
    | "task"
    | "label"
    | "timeEntry"
    | "activity"
    | "comment"
    | "column"
    | "workflowRule"
    | "project",
  id: string,
): Promise<string | null> {
  try {
    const [row] = await runSql(
      Effect.flatMap(SqlClient, (sql) => organizationOf(sql, resource, id)),
    );
    return row?.organizationId || null;
  } catch (error) {
    console.error(`Error looking up organizationId for ${resource}:`, error);
    return null;
  }
}

function organizationOf(
  sql: SqlClient,
  resource: Extract<OrganizationIdSource, { type: "lookup" }>["resource"],
  id: string,
) {
  type Row = { organizationId: string | null };
  switch (resource) {
    case "board":
      return sql<Row>`SELECT organization_id AS "organizationId" FROM board
        WHERE id = ${id} LIMIT 1`;
    case "project":
      return sql<Row>`SELECT organization_id AS "organizationId" FROM project
        WHERE id = ${id} LIMIT 1`;
    case "label":
      return sql<Row>`SELECT organization_id AS "organizationId" FROM label
        WHERE id = ${id} LIMIT 1`;
    case "task":
      return sql<Row>`SELECT board.organization_id AS "organizationId"
        FROM task JOIN board ON task.board_id = board.id
        WHERE task.id = ${id} LIMIT 1`;
    case "timeEntry":
      return sql<Row>`SELECT board.organization_id AS "organizationId"
        FROM time_entry JOIN task ON time_entry.task_id = task.id
          JOIN board ON task.board_id = board.id
        WHERE time_entry.id = ${id} LIMIT 1`;
    case "activity":
      return sql<Row>`SELECT board.organization_id AS "organizationId"
        FROM activity JOIN task ON activity.task_id = task.id
          JOIN board ON task.board_id = board.id
        WHERE activity.id = ${id} LIMIT 1`;
    case "comment":
      return sql<Row>`SELECT board.organization_id AS "organizationId"
        FROM activity JOIN task ON activity.task_id = task.id
          JOIN board ON task.board_id = board.id
        WHERE activity.id = ${id} AND activity.type = 'comment' LIMIT 1`;
    case "column":
      return sql<Row>`SELECT board.organization_id AS "organizationId"
        FROM "column" JOIN board ON "column".board_id = board.id
        WHERE "column".id = ${id} LIMIT 1`;
    case "workflowRule":
      return sql<Row>`SELECT board.organization_id AS "organizationId"
        FROM workflow_rule JOIN board ON workflow_rule.board_id = board.id
        WHERE workflow_rule.id = ${id} LIMIT 1`;
  }
}

type BoardResource = Exclude<
  Extract<OrganizationIdSource, { type: "lookup" }>["resource"],
  "label" | "project"
>;

async function lookupBoardId(
  resource: BoardResource,
  id: string,
): Promise<string | null> {
  if (resource === "board") return id;
  const [row] = await runSql(
    Effect.flatMap(SqlClient, (sql) => boardOf(sql, resource, id)),
  );
  return row?.boardId ?? null;
}

function boardOf(
  sql: SqlClient,
  resource: Exclude<BoardResource, "board">,
  id: string,
) {
  type Row = { boardId: string };
  switch (resource) {
    case "task":
      return sql<Row>`SELECT board_id AS "boardId" FROM task
        WHERE id = ${id} LIMIT 1`;
    case "timeEntry":
      return sql<Row>`SELECT task.board_id AS "boardId"
        FROM time_entry JOIN task ON time_entry.task_id = task.id
        WHERE time_entry.id = ${id} LIMIT 1`;
    case "activity":
      return sql<Row>`SELECT task.board_id AS "boardId"
        FROM activity JOIN task ON activity.task_id = task.id
        WHERE activity.id = ${id} LIMIT 1`;
    case "comment":
      return sql<Row>`SELECT task.board_id AS "boardId"
        FROM activity JOIN task ON activity.task_id = task.id
        WHERE activity.id = ${id} AND activity.type = 'comment' LIMIT 1`;
    case "column":
      return sql<Row>`SELECT board_id AS "boardId" FROM "column"
        WHERE id = ${id} LIMIT 1`;
    case "workflowRule":
      return sql<Row>`SELECT board_id AS "boardId" FROM workflow_rule
        WHERE id = ${id} LIMIT 1`;
  }
}

export const organizationAccess = {
  fromQuery: (key = "organizationId") =>
    organizationAccessMiddleware({ sources: [{ type: "query", key }] }),

  fromBody: (key = "organizationId") =>
    organizationAccessMiddleware({ sources: [{ type: "body", key }] }),

  fromParam: (key = "organizationId") =>
    organizationAccessMiddleware({ sources: [{ type: "param", key }] }),

  fromBoard: (idKey = "id") =>
    organizationAccessMiddleware({
      sources: [{ type: "lookup", resource: "board", idKey }],
    }),

  fromProject: (idKey = "id") =>
    organizationAccessMiddleware({
      sources: [{ type: "lookup", resource: "project", idKey }],
    }),

  fromTask: (idKey = "id") =>
    organizationAccessMiddleware({
      sources: [
        { type: "lookup", resource: "task", idKey },
        { type: "query", key: "organizationId" },
      ],
    }),

  fromTaskId: (idKey = "taskId") =>
    organizationAccessMiddleware({
      sources: [
        { type: "lookup", resource: "task", idKey },
        { type: "query", key: "organizationId" },
      ],
    }),

  fromLabel: (idKey = "id") =>
    organizationAccessMiddleware({
      sources: [
        { type: "lookup", resource: "label", idKey },
        { type: "query", key: "organizationId" },
      ],
    }),

  fromTimeEntry: (idKey = "id") =>
    organizationAccessMiddleware({
      sources: [
        { type: "lookup", resource: "timeEntry", idKey },
        { type: "query", key: "organizationId" },
      ],
    }),

  fromActivity: (idKey = "id") =>
    organizationAccessMiddleware({
      sources: [
        { type: "lookup", resource: "activity", idKey },
        { type: "query", key: "organizationId" },
      ],
    }),

  fromComment: (idKey = "id") =>
    organizationAccessMiddleware({
      sources: [
        { type: "lookup", resource: "comment", idKey },
        { type: "query", key: "organizationId" },
      ],
    }),

  fromColumn: (idKey = "id") =>
    organizationAccessMiddleware({
      sources: [
        { type: "lookup", resource: "column", idKey },
        { type: "query", key: "organizationId" },
      ],
    }),

  fromWorkflowRule: (idKey = "id") =>
    organizationAccessMiddleware({
      sources: [
        { type: "lookup", resource: "workflowRule", idKey },
        { type: "query", key: "organizationId" },
      ],
    }),
};
