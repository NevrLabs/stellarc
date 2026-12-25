import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";
import { publishEvent } from "../events";

/** Projects that have scoped the given task, with their organization. */
export async function getProjectTicketMemberships(
  taskId: string,
): Promise<ReadonlyArray<{ projectId: string; organizationId: string }>> {
  return runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ projectId: string; organizationId: string }>`
        SELECT ticket.project_id AS "projectId",
          project.organization_id AS "organizationId"
        FROM project_ticket ticket
          JOIN project ON ticket.project_id = project.id
        WHERE ticket.task_id = ${taskId}`,
    ),
  );
}

/**
 * Fan `project.updated` out to every Project that has scoped the given task.
 *
 * Task lifecycle mutations (status, archive, delete, restore, permanent
 * delete, move) change a scoped ticket's progress eligibility or completion,
 * so each affected Project must refresh its derived progress and ticket list
 * in other tabs/clients. No ticket payload is broadcast — the client refetches
 * through the authorization-filtered Project API.
 */
export async function publishProjectTicketUpdates(
  taskId: string,
): Promise<void> {
  const memberships = await getProjectTicketMemberships(taskId);
  for (const membership of memberships) {
    await publishEvent("project.updated", {
      organizationId: membership.organizationId,
      projectId: membership.projectId,
    });
  }
}
