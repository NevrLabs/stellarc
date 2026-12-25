import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { now } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { requireResourcePrivilege } from "../../resource-access";
import { findProjectById } from "../project-projection";
import { validateProjectLeads } from "../validate-project-leads";
import {
  assertValidProjectPriority,
  assertValidProjectStatus,
} from "./create-project";

export type UpdateProjectInput = {
  organizationId: string;
  updatedBy: string;
  name: string;
  summary: string;
  status: string;
  priority: string | null;
  icon: string | null;
  color: string | null;
  description: string | null;
  successCriteria: string | null;
  leadUserId: string;
  leadTeamId: string | null;
  startDate: string | null;
  targetDate: string | null;
  orgPrivilege: string | null;
};

async function updateProject(projectId: string, input: UpdateProjectInput) {
  assertValidProjectStatus(input.status);
  assertValidProjectPriority(input.priority);

  await validateProjectLeads({
    organizationId: input.organizationId,
    leadUserId: input.leadUserId,
    leadTeamId: input.leadTeamId,
  });

  const [existing] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM project
        WHERE id = ${projectId} AND organization_id = ${input.organizationId}
        LIMIT 1`,
    ),
  );
  if (!existing) {
    throw new HTTPException(404, { message: "Project not found" });
  }

  // Who may edit it sends the value back as it is: only who manages the
  // project decides who sees it.
  const mayOpenOrHide = await requireResourcePrivilege({
    organizationId: input.organizationId,
    resourceType: "project",
    resourceId: projectId,
    userId: input.updatedBy,
    required: "manage",
  });
  const [updated] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) =>
        sql`UPDATE project SET ${sql.update({
          name: input.name,
          summary: input.summary,
          status: input.status,
          priority: input.priority,
          icon: input.icon,
          color: input.color,
          description: input.description,
          success_criteria: input.successCriteria,
          lead_user_id: input.leadUserId,
          lead_team_id: input.leadTeamId,
          start_date: input.startDate,
          target_date: input.targetDate,
          org_privilege: input.orgPrivilege,
          updated_at: now(),
        })} WHERE id = ${projectId} AND (${mayOpenOrHide}
          OR org_privilege IS NOT DISTINCT FROM ${input.orgPrivilege})
          RETURNING id`,
    ),
  );
  const project = await findProjectById(
    input.organizationId,
    projectId,
    input.updatedBy,
  );
  // Deleted meanwhile.
  if (!project) {
    throw new HTTPException(404, { message: "Project not found" });
  }
  if (!updated) {
    throw new HTTPException(403, {
      message: "Only people who manage this project can change who sees it",
    });
  }
  await publishEvent("project.updated", {
    organizationId: input.organizationId,
    projectId,
  });
  return project;
}

export default updateProject;
