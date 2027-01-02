import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { Hono } from "hono";
import { validator } from "hono-openapi";
import * as v from "valibot";
import { runSql } from "../database/effect-sql";
import { jsonRow } from "../utils/json-row";
import { organizationAccess } from "../utils/organization-access-middleware";
import { requireOrganizationPermission } from "../utils/require-organization-permission";

const offsetSchema = v.nullable(
  v.pipe(
    v.string(),
    v.regex(/^([+-])(\d{1,5})([mhdw])$/i),
    v.check((value) => {
      const match = /^([+-])(\d+)([mhdw])$/i.exec(value);
      if (!match) return false;
      const units = { m: 1 / 1440, h: 1 / 24, d: 1, w: 7 };
      const unit = match[3]?.toLowerCase() as keyof typeof units | undefined;
      return Boolean(unit && Number(match[2]) * units[unit] <= 3650);
    }),
  ),
);

const dataSchema = v.object({
  title: v.string(),
  description: v.nullable(v.string()),
  priority: v.nullable(v.string()),
  startDate: v.nullable(v.string()),
  dueDate: v.nullable(v.string()),
  status: v.optional(v.nullable(v.string())),
  labels: v.optional(v.array(v.string())),
  startDateOffset: v.optional(offsetSchema),
  dueDateOffset: v.optional(offsetSchema),
});

type TaskTemplateRow = {
  id: string;
  organizationId: string;
  name: string;
  data: v.InferOutput<typeof dataSchema>;
  createdAt: Date;
  updatedAt: Date;
};

/** The columns of `task_template` under the API's names, in its key order.
 * A constant, so `sql.literal` may take it: nothing of a request is in it. */
const TASK_TEMPLATE = `id, organization_id AS "organizationId", name, data,
  created_at AS "createdAt", updated_at AS "updatedAt"`;

const taskTemplate = new Hono<{ Variables: { userId: string } }>()
  .get(
    "/organization/:organizationId",
    validator("param", v.object({ organizationId: v.string() })),
    organizationAccess.fromParam("organizationId"),
    async (c) => {
      const { organizationId } = c.req.valid("param");
      return c.json(
        await runSql(
          Effect.flatMap(
            SqlClient,
            (sql) => sql<TaskTemplateRow>`
              SELECT ${sql.literal(TASK_TEMPLATE)} FROM task_template
              WHERE organization_id = ${organizationId} ORDER BY name`,
          ),
        ),
      );
    },
  )
  .post(
    "/organization/:organizationId",
    validator("param", v.object({ organizationId: v.string() })),
    validator(
      "json",
      v.object({
        name: v.pipe(v.string(), v.trim(), v.minLength(1)),
        data: dataSchema,
      }),
    ),
    organizationAccess.fromParam("organizationId"),
    requireOrganizationPermission({ organization: ["manage_settings"] }),
    async (c) => {
      const { organizationId } = c.req.valid("param");
      const { name, data } = c.req.valid("json");
      const [created] = await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql<TaskTemplateRow>`INSERT INTO task_template
            (id, organization_id, name, data)
            VALUES (${createId()}, ${organizationId}, ${name},
              ${PgTypes.jsonb(data)})
            RETURNING ${sql.literal(TASK_TEMPLATE)}`,
        ),
      );
      return c.json(created);
    },
  )
  .put(
    "/organization/:organizationId/:id",
    validator(
      "param",
      v.object({ organizationId: v.string(), id: v.string() }),
    ),
    validator(
      "json",
      v.object({
        name: v.pipe(v.string(), v.trim(), v.minLength(1)),
        data: dataSchema,
      }),
    ),
    organizationAccess.fromParam("organizationId"),
    requireOrganizationPermission({ organization: ["manage_settings"] }),
    async (c) => {
      const { organizationId, id } = c.req.valid("param");
      const { name, data } = c.req.valid("json");
      const [updated] = await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql<TaskTemplateRow>`UPDATE task_template SET ${sql.update({
            name,
            data: PgTypes.jsonb(data),
            updated_at: PgTypes.timestamp(new Date()),
          })} WHERE id = ${id} AND organization_id = ${organizationId}
            RETURNING ${sql.literal(TASK_TEMPLATE)}`,
        ),
      );
      return jsonRow(c, updated);
    },
  )
  .delete(
    "/organization/:organizationId/:id",
    validator(
      "param",
      v.object({ organizationId: v.string(), id: v.string() }),
    ),
    organizationAccess.fromParam("organizationId"),
    requireOrganizationPermission({ organization: ["manage_settings"] }),
    async (c) => {
      const { organizationId, id } = c.req.valid("param");
      const [deleted] = await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql<TaskTemplateRow>`DELETE FROM task_template
            WHERE id = ${id} AND organization_id = ${organizationId}
            RETURNING ${sql.literal(TASK_TEMPLATE)}`,
        ),
      );
      return jsonRow(c, deleted);
    },
  );

export default taskTemplate;
