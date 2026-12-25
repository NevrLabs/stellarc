import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describeRoute, resolver, validator } from "hono-openapi";
import * as v from "valibot";
import { runSql } from "../database/effect-sql";
import { organizationAccess } from "../utils/organization-access-middleware";
import { requireOrganizationPermission } from "../utils/require-organization-permission";
import { validateOrganizationAccess } from "../utils/validate-organization-access";
import createTaskRelation from "./controllers/create-task-relation";
import deleteTaskRelation from "./controllers/delete-task-relation";
import getBoardTaskRelations from "./controllers/get-board-task-relations";
import getTaskRelations from "./controllers/get-task-relations";

const taskRelationSchema = v.object({
  id: v.string(),
  sourceTaskId: v.string(),
  targetTaskId: v.string(),
  relationType: v.string(),
  createdAt: v.date(),
});

/** The organization that a task belongs to. */
const findOrganization = (taskId: string) =>
  runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ organizationId: string }>`
        SELECT board.organization_id AS "organizationId"
        FROM task JOIN board ON task.board_id = board.id
        WHERE task.id = ${taskId} LIMIT 1`,
    ),
  );

const taskRelation = new Hono<{
  Variables: {
    userId: string;
    organizationId: string;
    apiKey?: { id: string };
  };
}>()
  .get(
    "/board/:boardId",
    describeRoute({
      operationId: "getBoardTaskRelations",
      tags: ["Task Relations"],
      description: "Get all relations between tasks on a board",
      responses: {
        200: {
          description: "Task relations scoped to a single board",
          content: {
            "application/json": {
              schema: resolver(
                v.object({
                  relations: v.array(
                    v.object({
                      id: v.string(),
                      sourceTaskId: v.string(),
                      targetTaskId: v.string(),
                      relationType: v.string(),
                    }),
                  ),
                  foreignTasks: v.array(v.any()),
                }),
              ),
            },
          },
        },
      },
    }),
    validator("param", v.object({ boardId: v.string() })),
    organizationAccess.fromBoard("boardId"),
    async (c) => {
      const { boardId } = c.req.valid("param");
      return c.json(
        await getBoardTaskRelations(
          boardId,
          c.get("organizationId"),
          c.get("userId"),
        ),
      );
    },
  )
  .get(
    "/:taskId",
    describeRoute({
      operationId: "getTaskRelations",
      tags: ["Task Relations"],
      description: "Get all relations for a task",
      responses: {
        200: {
          description: "Task relations with associated task data",
          content: {
            "application/json": { schema: resolver(v.any()) },
          },
        },
      },
    }),
    validator("param", v.object({ taskId: v.string() })),
    organizationAccess.fromTaskId("taskId"),
    async (c) => {
      const { taskId } = c.req.valid("param");
      const relations = await getTaskRelations(
        taskId,
        c.get("organizationId"),
        c.get("userId"),
      );
      return c.json(relations);
    },
  )
  .post(
    "/",
    describeRoute({
      operationId: "createTaskRelation",
      tags: ["Task Relations"],
      description: "Create a relation between two tasks",
      responses: {
        200: {
          description: "Task relation created successfully",
          content: {
            "application/json": { schema: resolver(taskRelationSchema) },
          },
        },
      },
    }),
    validator(
      "json",
      v.object({
        sourceTaskId: v.string(),
        targetTaskId: v.string(),
        relationType: v.picklist(["subtask", "blocks", "related"]),
      }),
    ),
    async (c, next) => {
      const userId = c.get("userId");
      if (!userId) {
        throw new HTTPException(401, { message: "Unauthorized" });
      }
      const { sourceTaskId } = c.req.valid("json");
      const [task] = await findOrganization(sourceTaskId);
      if (!task) {
        throw new HTTPException(404, { message: "Source task not found" });
      }
      await validateOrganizationAccess(
        userId,
        task.organizationId,
        c.get("apiKey")?.id,
      );
      c.set("organizationId", task.organizationId);
      return next();
    },
    requireOrganizationPermission({ task: ["update"] }),
    async (c) => {
      const userId = c.get("userId");
      const { sourceTaskId, targetTaskId, relationType } = c.req.valid("json");
      const relation = await createTaskRelation({
        sourceTaskId,
        targetTaskId,
        relationType,
        userId,
        organizationId: c.get("organizationId"),
      });
      return c.json(relation);
    },
  )
  .delete(
    "/:id",
    describeRoute({
      operationId: "deleteTaskRelation",
      tags: ["Task Relations"],
      description: "Delete a task relation",
      responses: {
        200: {
          description: "Task relation deleted successfully",
          content: {
            "application/json": { schema: resolver(taskRelationSchema) },
          },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    async (c, next) => {
      const userId = c.get("userId");
      if (!userId) {
        throw new HTTPException(401, { message: "Unauthorized" });
      }
      const { id } = c.req.valid("param");
      const [rel] = await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql<{ sourceTaskId: string }>`
            SELECT source_task_id AS "sourceTaskId" FROM task_relation
            WHERE id = ${id} LIMIT 1`,
        ),
      );
      if (!rel) {
        throw new HTTPException(404, { message: "Task relation not found" });
      }
      const [task] = await findOrganization(rel.sourceTaskId);
      if (!task) {
        throw new HTTPException(404, { message: "Task not found" });
      }
      await validateOrganizationAccess(
        userId,
        task.organizationId,
        c.get("apiKey")?.id,
      );
      c.set("organizationId", task.organizationId);
      return next();
    },
    requireOrganizationPermission({ task: ["update"] }),
    async (c) => {
      const userId = c.get("userId");
      const { id } = c.req.valid("param");
      const relation = await deleteTaskRelation(id, userId);
      return c.json(relation);
    },
  );

export default taskRelation;
