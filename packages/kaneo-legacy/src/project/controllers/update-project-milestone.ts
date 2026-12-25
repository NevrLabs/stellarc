import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { now } from "../../../../kaneo/src/rows";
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
 * Update mutable metadata/order only. Omitted optional fields retain their
 * values; explicit null clears description/target date. Completion attribution
 * is never authored through generic update.
 */
async function updateProjectMilestone(
  organizationId: string,
  projectId: string,
  milestoneId: string,
  userId: string,
  input: {
    name: string;
    description?: string | null;
    targetDate?: string | null;
    rank: number;
  },
) {
  const name = parseMilestoneName(input.name);
  const rank = parseMilestoneRank(input.rank);
  const changes = {
    name,
    rank: PgTypes.int4(rank),
    ...(input.description !== undefined && {
      description: parseMilestoneDescription(input.description),
    }),
    ...(input.targetDate !== undefined && {
      target_date: parseMilestoneTargetDate(input.targetDate),
    }),
    updated_at: now(),
  };

  const [updated] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`UPDATE project_milestone SET ${sql.update(changes)}
        WHERE project_id = ${projectId} AND id = ${milestoneId}
        RETURNING id`,
    ),
  );
  if (!updated) {
    throw new HTTPException(404, { message: "Project not found" });
  }

  await publishEvent("project.updated", { organizationId, projectId });

  const milestone = await getProjectMilestone(
    organizationId,
    projectId,
    milestoneId,
    userId,
  );
  if (!milestone) {
    throw new HTTPException(404, { message: "Project not found" });
  }
  return milestone;
}

export default updateProjectMilestone;
