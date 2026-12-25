import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { normalizeProjectSlug } from "../../identity/identity";
import { VALID_PRIORITIES } from "../../task/validate-task-fields";
import { findProjectById } from "../project-projection";
import { validateProjectLeads } from "../validate-project-leads";

export const PROJECT_STATUSES = [
  "planned",
  "started",
  "completed",
  "canceled",
] as const;
const PROJECT_SLUG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
}

export function assertValidProjectStatus(status: string): void {
  if (!(PROJECT_STATUSES as readonly string[]).includes(status)) {
    throw new HTTPException(400, {
      message: `Invalid status "${status}". Valid values: ${PROJECT_STATUSES.join(", ")}`,
    });
  }
}

export function assertValidProjectPriority(priority: string | null): void {
  if (priority === null || priority === undefined) return;
  if (!(VALID_PRIORITIES as readonly string[]).includes(priority)) {
    throw new HTTPException(400, {
      message: `Invalid priority "${priority}". Valid values: ${VALID_PRIORITIES.join(", ")}`,
    });
  }
}

export type CreateProjectInput = {
  organizationId: string;
  name: string;
  summary: string;
  leadUserId: string;
  leadTeamId?: string | null;
  createdBy: string;
  slug?: string;
  status?: string;
  priority?: string | null;
  icon?: string | null;
  color?: string | null;
  description?: string | null;
  successCriteria?: string | null;
  startDate?: string | null;
  targetDate?: string | null;
};

async function createProject(input: CreateProjectInput): Promise<string> {
  const status = input.status ?? "planned";
  assertValidProjectStatus(status);
  assertValidProjectPriority(input.priority ?? null);

  await validateProjectLeads({
    organizationId: input.organizationId,
    leadUserId: input.leadUserId,
    leadTeamId: input.leadTeamId,
  });

  const requestedSlug = normalizeProjectSlug(input.slug || slugify(input.name));
  if (
    requestedSlug.length < 2 ||
    requestedSlug.length > 63 ||
    !PROJECT_SLUG.test(requestedSlug)
  ) {
    throw new HTTPException(400, { message: "Invalid project slug" });
  }

  return runSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const [existingCanonical] = yield* sql`SELECT id FROM project
            WHERE organization_id = ${input.organizationId}
              AND lower(slug) = ${requestedSlug} LIMIT 1`;
          const [existingAlias] = yield* sql`SELECT id FROM project_slug_alias
            WHERE organization_id = ${input.organizationId}
              AND lower(slug) = ${requestedSlug} LIMIT 1`;
          if (existingCanonical || existingAlias)
            return yield* Effect.fail(
              new HTTPException(409, {
                message: "Project slug is already reserved",
              }),
            );

          const id = createId();
          yield* sql`INSERT INTO project ${sql.insert({
            id,
            organization_id: input.organizationId,
            name: input.name,
            summary: input.summary,
            slug: requestedSlug,
            status,
            priority: input.priority ?? null,
            lead_user_id: input.leadUserId,
            lead_team_id: input.leadTeamId ?? null,
            icon: input.icon ?? null,
            color: input.color ?? null,
            description: input.description ?? null,
            success_criteria: input.successCriteria ?? null,
            start_date: input.startDate ?? null,
            target_date: input.targetDate ?? null,
            created_by: input.createdBy,
          })}`;
          return id;
        }),
      );
    }),
  );
}

export default async function createProjectController(
  input: CreateProjectInput,
) {
  const id = await createProject(input);
  const project = await findProjectById(
    input.organizationId,
    id,
    input.createdBy,
  );
  if (!project) {
    throw new HTTPException(500, { message: "Failed to load created project" });
  }
  await publishEvent("project.created", {
    organizationId: input.organizationId,
    projectId: id,
  });
  return project;
}
