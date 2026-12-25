import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";
import {
  getResourcePrivilege,
  listAccessibleResourceIds,
} from "../resource-access";

/** KFL-367 derived, authorization-filtered project progress. */
export type ProjectProgress = {
  completed: number;
  eligible: number;
  percent: number | null;
};

/** Authorization-safe ticket projection for a scoped Project ticket. */
export type ProjectTicket = {
  id: string;
  boardId: string;
  boardSlug: string;
  boardName: string;
  number: number;
  key: string;
  title: string;
  status: string;
  priority: string | null;
  archivedAt: Date | null;
  startDate: Date | null;
  dueDate: Date | null;
  projectMilestoneId: string | null;
  rank: number;
  addedAt: Date;
  addedBy: string;
};

/** KFL-369 derived, authorization-filtered Project Milestone projection. */
export type ProjectMilestone = {
  id: string;
  projectId: string;
  name: string;
  description: string | null;
  targetDate: string | null;
  rank: number;
  completedAt: Date | null;
  completedBy: { id: string; name: string | null } | null;
  createdAt: Date;
  updatedAt: Date;
  progress: ProjectProgress;
};

/** Raw membership + task + board join row before visibility filtering. */
type MembershipRow = {
  projectId: string;
  taskId: string;
  boardId: string;
  boardSlug: string;
  boardName: string;
  number: number;
  title: string;
  status: string;
  priority: string | null;
  archivedAt: Date | null;
  startDate: Date | null;
  dueDate: Date | null;
  deletedAt: Date | null;
  rank: number;
  addedAt: Date;
  addedBy: string;
  projectMilestoneId: string | null;
};

type ProjectRow = {
  id: string;
  organizationId: string;
  slug: string;
  name: string;
  icon: string | null;
  color: string | null;
  summary: string;
  description: string | null;
  successCriteria: string | null;
  status: string;
  priority: string | null;
  leadUserId: string;
  leadUserName: string | null;
  leadTeamId: string | null;
  leadTeamName: string | null;
  startDate: string | null;
  targetDate: string | null;
  orgPrivilege: string | null;
  archivedAt: Date | null;
  archivedBy: string | null;
  archivedByName: string | null;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string;
};

/** The start of every query for projects, in the API's key order. A constant,
 * so `sql.literal` may take it: nothing of a request is in it. */
const SELECT_PROJECT = `SELECT project.id,
    project.organization_id AS "organizationId", project.slug, project.name,
    project.icon, project.color, project.summary, project.description,
    project.success_criteria AS "successCriteria", project.status,
    project.priority, project.lead_user_id AS "leadUserId",
    lead.name AS "leadUserName", project.lead_team_id AS "leadTeamId",
    team.name AS "leadTeamName", project.start_date AS "startDate",
    project.target_date AS "targetDate",
    project.org_privilege AS "orgPrivilege",
    project.archived_at AS "archivedAt", project.archived_by AS "archivedBy",
    archiver.name AS "archivedByName", project.created_at AS "createdAt",
    project.updated_at AS "updatedAt", project.created_by AS "createdBy"
  FROM project
    LEFT JOIN "user" lead ON project.lead_user_id = lead.id
    LEFT JOIN team ON project.lead_team_id = team.id
    LEFT JOIN "user" archiver ON project.archived_by = archiver.id`;

/**
 * One set-based query for the membership rows of one or many projects, joined
 * through Task to Board so progress and the ticket list share the same source.
 */
async function loadMembershipRows(
  projectIds: string[],
): Promise<ReadonlyArray<MembershipRow>> {
  if (projectIds.length === 0) return [];
  return runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<MembershipRow>`SELECT ticket.project_id AS "projectId",
          task.id AS "taskId", task.board_id AS "boardId",
          board.slug AS "boardSlug", board.name AS "boardName", task.number,
          task.title, task.status, task.priority,
          task.archived_at AS "archivedAt", task.start_date AS "startDate",
          task.due_date AS "dueDate", task.deleted_at AS "deletedAt",
          ticket.rank, ticket.added_at AS "addedAt",
          ticket.added_by AS "addedBy",
          ticket.project_milestone_id AS "projectMilestoneId"
        FROM project_ticket ticket
          JOIN task ON ticket.task_id = task.id
          JOIN board ON task.board_id = board.id
        WHERE ticket.project_id = ANY(${projectIds})`,
    ),
  );
}

/**
 * Intersect the membership rows with the Board IDs the requester can actually
 * view. A Project grant never grants Board/Ticket access, so an invisible
 * board must not leak its tickets nor contribute to the aggregate.
 */
async function filterVisibleRows(
  organizationId: string,
  userId: string,
  rows: ReadonlyArray<MembershipRow>,
): Promise<MembershipRow[]> {
  if (rows.length === 0) return [];
  const boardIds = [...new Set(rows.map((row) => row.boardId))];
  const visibleBoardIds = new Set(
    await listAccessibleResourceIds({
      organizationId,
      resourceType: "board",
      userId,
      resourceIds: boardIds,
    }),
  );
  return rows.filter((row) => visibleBoardIds.has(row.boardId));
}

/**
 * Eligible = visible tickets that are neither deleted nor archived nor in a
 * `canceled`/`duplicate` terminal state. `done` is the only completed status.
 */
export function deriveProjectProgress(rows: MembershipRow[]): ProjectProgress {
  const eligible = rows.filter(
    (row) =>
      row.deletedAt === null &&
      row.archivedAt === null &&
      row.status !== "canceled" &&
      row.status !== "duplicate",
  );
  const completed = eligible.filter((row) => row.status === "done").length;
  const eligibleCount = eligible.length;
  return {
    completed,
    eligible: eligibleCount,
    percent: eligibleCount === 0 ? null : (completed / eligibleCount) * 100,
  };
}

export function toProjectTicket(row: MembershipRow): ProjectTicket {
  return {
    id: row.taskId,
    boardId: row.boardId,
    boardSlug: row.boardSlug,
    boardName: row.boardName,
    number: row.number,
    key: `${row.boardSlug}-${row.number}`,
    title: row.title,
    status: row.status,
    priority: row.priority,
    archivedAt: row.archivedAt,
    startDate: row.startDate,
    dueDate: row.dueDate,
    projectMilestoneId: row.projectMilestoneId ?? null,
    rank: row.rank,
    addedAt: row.addedAt,
    addedBy: row.addedBy,
  };
}

export async function listProjectTickets(
  organizationId: string,
  projectId: string,
  userId: string,
): Promise<{ tickets: ProjectTicket[]; progress: ProjectProgress }> {
  const rows = await filterVisibleRows(
    organizationId,
    userId,
    await loadMembershipRows([projectId]),
  );
  const orderedRows = [...rows].sort(
    (left, right) =>
      left.rank - right.rank ||
      left.addedAt.getTime() - right.addedAt.getTime() ||
      left.taskId.localeCompare(right.taskId),
  );
  return {
    tickets: orderedRows.map(toProjectTicket),
    progress: deriveProjectProgress(rows),
  };
}

/**
 * Ordered, requester-filtered Project Milestones with progress derived from the
 * same visible/eligible membership set KFL-367 uses. Progress is per-milestone:
 * only rows whose `project_milestone_id` matches the milestone contribute.
 */
export async function listProjectMilestones(
  organizationId: string,
  projectId: string,
  userId: string,
): Promise<ProjectMilestone[]> {
  const milestones = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<
        Omit<ProjectMilestone, "completedBy" | "progress"> & {
          completedById: string | null;
          completedByName: string | null;
        }
      >`SELECT milestone.id, milestone.project_id AS "projectId",
          milestone.name, milestone.description,
          milestone.target_date AS "targetDate", milestone.rank,
          milestone.completed_at AS "completedAt",
          milestone.completed_by AS "completedById",
          completer.name AS "completedByName",
          milestone.created_at AS "createdAt",
          milestone.updated_at AS "updatedAt"
        FROM project_milestone milestone
          LEFT JOIN "user" completer ON milestone.completed_by = completer.id
        WHERE milestone.project_id = ${projectId}
        ORDER BY milestone.rank, milestone.created_at, milestone.id`,
    ),
  );

  const rows = await filterVisibleRows(
    organizationId,
    userId,
    await loadMembershipRows([projectId]),
  );

  return milestones.map((milestone) => ({
    id: milestone.id,
    projectId: milestone.projectId,
    name: milestone.name,
    description: milestone.description,
    targetDate: milestone.targetDate,
    rank: milestone.rank,
    completedAt: milestone.completedAt,
    completedBy: milestone.completedById
      ? { id: milestone.completedById, name: milestone.completedByName }
      : null,
    createdAt: milestone.createdAt,
    updatedAt: milestone.updatedAt,
    progress: deriveProjectProgress(
      rows.filter((row) => row.projectMilestoneId === milestone.id),
    ),
  }));
}

/** Single authorization-safe Project Milestone projection (or null). */
export async function getProjectMilestone(
  organizationId: string,
  projectId: string,
  milestoneId: string,
  userId: string,
): Promise<ProjectMilestone | null> {
  const milestones = await listProjectMilestones(
    organizationId,
    projectId,
    userId,
  );
  return milestones.find((milestone) => milestone.id === milestoneId) ?? null;
}

/** Single authorization-safe ticket projection for a scoped ticket. */
export async function findProjectTicket(
  organizationId: string,
  projectId: string,
  taskId: string,
  userId: string,
): Promise<ProjectTicket | null> {
  const { tickets } = await listProjectTickets(
    organizationId,
    projectId,
    userId,
  );
  return tickets.find((ticket) => ticket.id === taskId) ?? null;
}

export async function getProjectProgress(
  organizationId: string,
  projectId: string,
  userId: string,
): Promise<ProjectProgress> {
  const rows = await filterVisibleRows(
    organizationId,
    userId,
    await loadMembershipRows([projectId]),
  );
  return deriveProjectProgress(rows);
}

/** Batch progress for many projects sharing one visible-board computation. */
export async function getProjectsProgressMap(
  organizationId: string,
  projectIds: string[],
  userId: string,
): Promise<Map<string, ProjectProgress>> {
  const rows = await filterVisibleRows(
    organizationId,
    userId,
    await loadMembershipRows(projectIds),
  );
  const map = new Map<string, ProjectProgress>();
  for (const projectId of projectIds) {
    map.set(
      projectId,
      deriveProjectProgress(rows.filter((row) => row.projectId === projectId)),
    );
  }
  return map;
}

export async function findProjectById(
  organizationId: string,
  projectId: string,
  userId: string,
) {
  const [row] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<ProjectRow>`${sql.literal(SELECT_PROJECT)}
        WHERE project.id = ${projectId}
          AND project.organization_id = ${organizationId}
        LIMIT 1`,
    ),
  );
  if (!row) return null;
  const viewerPrivilege = await getResourcePrivilege({
    organizationId,
    resourceType: "project",
    resourceId: projectId,
    userId,
  });
  return {
    ...row,
    viewerPrivilege,
    progress: await getProjectProgress(organizationId, projectId, userId),
    health: null,
  };
}

export async function findProjectBySlug(
  organizationId: string,
  slug: string,
  userId: string,
) {
  const normalized = slug.toLowerCase();
  const [row] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<ProjectRow>`${sql.literal(SELECT_PROJECT)}
        WHERE project.organization_id = ${organizationId}
          AND lower(project.slug) = ${normalized}
        LIMIT 1`,
    ),
  );
  if (!row) return null;
  return {
    ...row,
    progress: await getProjectProgress(organizationId, row.id, userId),
    health: null,
  };
}

export async function listProjectsForOrganization(
  organizationId: string,
  includeArchived: boolean,
  userId: string,
) {
  const rows = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<ProjectRow>`${sql.literal(SELECT_PROJECT)}
        WHERE project.organization_id = ${organizationId}
          ${includeArchived ? sql`` : sql`AND project.archived_at IS NULL`}
        ORDER BY project.created_at`,
    ),
  );

  const progressMap = await getProjectsProgressMap(
    organizationId,
    rows.map((row) => row.id),
    userId,
  );

  return rows.map((row) => ({
    ...row,
    progress: progressMap.get(row.id) ?? {
      completed: 0,
      eligible: 0,
      percent: null,
    },
    health: null,
  }));
}
