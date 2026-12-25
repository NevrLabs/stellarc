import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { getProjectMilestone } from "../project-projection";
import {
  parseMilestoneDescription,
  parseMilestoneName,
  parseMilestoneRank,
  parseMilestoneTargetDate,
} from "./milestone-fields";

/**
 * Create an open Project Milestone. Completion fields are never authored here:
 * a new milestone is always open with null completion attribution.
 */
async function createProjectMilestone(
  organizationId: string,
  projectId: string,
  userId: string,
  input: {
    name: string;
    description?: string | null;
    targetDate?: string | null;
    rank?: number;
  },
) {
  const name = parseMilestoneName(input.name);
  const description = parseMilestoneDescription(input.description);
  const targetDate = parseMilestoneTargetDate(input.targetDate);
  const rank = parseMilestoneRank(input.rank);

  const id = createId();
  await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`INSERT INTO project_milestone
        (id, project_id, name, description, target_date, rank)
        VALUES (${id}, ${projectId}, ${name}, ${description}, ${targetDate},
          ${PgTypes.int4(rank)})`,
    ),
  );

  // Post-commit: refresh Project and Milestone consumers in this organization.
  await publishEvent("project.updated", { organizationId, projectId });

  const milestone = await getProjectMilestone(
    organizationId,
    projectId,
    id,
    userId,
  );
  if (!milestone) {
    throw new HTTPException(500, { message: "Failed to load milestone" });
  }
  return milestone;
}

export default createProjectMilestone;
