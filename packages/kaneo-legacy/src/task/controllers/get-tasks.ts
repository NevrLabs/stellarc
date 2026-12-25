import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import getTaskFlags from "../../flag/controllers/get-task-flags";
import { shownOfRepos } from "../../repo/board-access";
import { onVisibleBoards } from "../board-access";

type GetTasksOptions = {
  assigneeId?: string;
  dueAfter?: string;
  dueBefore?: string;
  limit?: number;
  page?: number;
  priority?: string;
  sortBy?:
    | "createdAt"
    | "priority"
    | "dueDate"
    | "position"
    | "title"
    | "number";
  sortOrder?: "asc" | "desc";
  status?: string;
};

export function shouldIncludeTaskLabel(
  source: string,
  boardIsRepoSynced: boolean,
) {
  return source !== "repo" || boardIsRepoSynced;
}

/** What a board can be sorted by. Constants, so `sql.literal` may take them:
 * a request only chooses one. */
const SORT_COLUMNS: Record<NonNullable<GetTasksOptions["sortBy"]>, string> = {
  createdAt: "task.created_at",
  priority: `CASE
    WHEN task.priority = 'urgent' THEN 4
    WHEN task.priority = 'high' THEN 3
    WHEN task.priority = 'medium' THEN 2
    WHEN task.priority = 'low' THEN 1
    ELSE 0
  END`,
  dueDate: "task.due_date",
  position: "task.position",
  title: "task.title",
  number: "task.number",
};

type BoardTask = {
  id: string;
  title: string;
  number: number | null;
  status: string;
  priority: string | null;
  startDate: Date | null;
  dueDate: Date | null;
  position: number | null;
  createdAt: Date;
  detailVersion: Date;
  archivedAt: Date | null;
  userId: string | null;
  teamId: string | null;
  milestoneId: string | null;
  milestoneName: string | null;
  assigneeName: string | null;
  assigneeId: string | null;
  assigneeImage: string | null;
  teamAssigneeName: string | null;
  boardId: string;
  boardArchivedAt: Date | null;
};

/** Without a `viewerId` for anybody, as on a public board. */
async function getTasks(
  boardId: string,
  options: GetTasksOptions = {},
  viewerId?: string,
) {
  const [board] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        id: string;
        name: string;
        slug: string;
        icon: string | null;
        description: string | null;
        isPublic: boolean | null;
        organizationId: string;
        defaultAssigneeId: string | null;
        defaultAssigneeTeamId: string | null;
        orgPrivilege: string | null;
        taskStatusOrder: string[];
        backlogStatusOrder: string[];
        subtaskDepthLimit: number;
      }>`SELECT id, name, slug, icon, description, is_public AS "isPublic",
          organization_id AS "organizationId",
          default_assignee_id AS "defaultAssigneeId",
          default_assignee_team_id AS "defaultAssigneeTeamId",
          org_privilege AS "orgPrivilege",
          task_status_order AS "taskStatusOrder",
          backlog_status_order AS "backlogStatusOrder",
          subtask_depth_limit AS "subtaskDepthLimit"
        FROM board WHERE id = ${boardId} LIMIT 1`,
    ),
  );

  if (!board) {
    throw new HTTPException(404, {
      message: "Board not found",
    });
  }

  const syncing = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM integration
        WHERE board_id = ${boardId} AND type = 'github' LIMIT 1`,
    ),
  );
  const boardIsRepoSynced = syncing.length > 0;

  const usePagination = options.page != null || options.limit != null;
  const page = options.page && options.page > 0 ? options.page : 1;
  const pageSize =
    options.limit && options.limit > 0 ? Math.min(options.limit, 100) : 50;
  const offset = (page - 1) * pageSize;

  const [total, paginatedTasks] = await runSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const conditions = [
        sql`task.board_id = ${boardId}`,
        sql`task.deleted_at IS NULL`,
      ];
      if (options.status) {
        conditions.push(sql`task.status = ${options.status}`);
      }
      if (options.priority) {
        conditions.push(sql`task.priority = ${options.priority}`);
      }
      if (options.assigneeId) {
        conditions.push(sql`task.assignee_id = ${options.assigneeId}`);
      }
      if (options.dueBefore) {
        const until = new Date(options.dueBefore).toISOString();
        conditions.push(sql`task.due_date <= ${until}`);
      }
      if (options.dueAfter) {
        const from = new Date(options.dueAfter).toISOString();
        conditions.push(sql`task.due_date >= ${from}`);
      }
      const where = sql.and(conditions);

      const [taskCount] = yield* sql<{ count: bigint }>`
        SELECT count(*) AS count FROM task WHERE ${where}`;

      // `archivedAt` (#226) is orthogonal to status. `boardArchivedAt`
      // (KFL-190) travels with every task: tickets on an archived board render
      // an "Archived" indicator.
      const tasks = yield* sql<BoardTask>`SELECT task.id, task.title,
          task.number, task.status, task.priority,
          task.start_date AS "startDate", task.due_date AS "dueDate",
          task.position, task.created_at AS "createdAt",
          task.updated_at AS "detailVersion",
          task.archived_at AS "archivedAt", task.assignee_id AS "userId",
          task.team_assignee_id AS "teamId",
          task.milestone_id AS "milestoneId",
          milestone.name AS "milestoneName", "user".name AS "assigneeName",
          "user".id AS "assigneeId", "user".image AS "assigneeImage",
          team.name AS "teamAssigneeName", task.board_id AS "boardId",
          board.archived_at AS "boardArchivedAt"
        FROM task
        LEFT JOIN "user" ON task.assignee_id = "user".id
        LEFT JOIN team ON task.team_assignee_id = team.id
        LEFT JOIN milestone ON task.milestone_id = milestone.id
        LEFT JOIN board ON task.board_id = board.id
        WHERE ${where}
        ORDER BY ${sql.literal(SORT_COLUMNS[options.sortBy ?? "position"])}
          ${options.sortOrder === "desc" ? sql`DESC` : sql`ASC`}
        ${
          // As text: PostgreSQL refuses a fraction that way.
          usePagination
            ? sql`LIMIT ${String(pageSize)} OFFSET ${String(offset)}`
            : sql``
        }`;

      return [Number(taskCount?.count ?? 0), tasks] as const;
    }),
  );

  const taskIds = paginatedTasks.map((task) => task.id);

  const [labelsData, externalLinksData, repoLinksData, activeFlags] =
    taskIds.length > 0
      ? await Promise.all([
          runSql(
            Effect.flatMap(
              SqlClient,
              (sql) => sql<{
                id: string;
                name: string;
                color: string;
                source: string;
                taskId: string | null;
              }>`SELECT id, name, color, source, task_id AS "taskId"
                FROM label WHERE task_id IN ${sql.in(taskIds)}`,
            ),
          ),
          runSql(
            Effect.flatMap(
              SqlClient,
              (sql) => sql<{
                id: string;
                taskId: string;
                integrationId: string | null;
                resourceType: string;
                externalId: string;
                url: string;
                title: string | null;
                metadata: string | null;
              }>`SELECT id, task_id AS "taskId",
                  integration_id AS "integrationId",
                  resource_type AS "resourceType",
                  external_id AS "externalId", url, title, metadata
                FROM external_link WHERE task_id IN ${sql.in(taskIds)}`,
            ),
          ),
          runSql(
            Effect.flatMap(
              SqlClient,
              (sql) => sql<{
                id: string;
                taskId: string;
                repoId: string | null;
                syncEnabled: boolean;
                issueNumber: number | null;
                issueTitle: string | null;
                issueUrl: string | null;
                pullRequestNumber: number | null;
                pullRequestTitle: string | null;
                pullRequestUrl: string | null;
              }>`SELECT link.id, link.task_id AS "taskId",
                  coalesce(repo_issue.repo_id, repo_pull_request.repo_id)
                    AS "repoId",
                  link.sync_enabled AS "syncEnabled",
                  repo_issue.number AS "issueNumber",
                  repo_issue.title AS "issueTitle",
                  repo_issue.url AS "issueUrl",
                  repo_pull_request.number AS "pullRequestNumber",
                  repo_pull_request.title AS "pullRequestTitle",
                  repo_pull_request.url AS "pullRequestUrl"
                FROM task_repo_item_link link
                LEFT JOIN repo_issue ON link.repo_issue_id = repo_issue.id
                LEFT JOIN repo_pull_request
                  ON link.repo_pull_request_id = repo_pull_request.id
                WHERE link.task_id IN ${sql.in(taskIds)}`,
            ),
          ),
          // They name people and hold their notes: not for a public board.
          viewerId ? getTaskFlags(taskIds) : [],
        ])
      : [[], [], [], []];

  const shown =
    externalLinksData.length + repoLinksData.length > 0
      ? await shownOfRepos(board.organizationId, viewerId)
      : null;

  const taskLabelsMap = new Map<
    string,
    Array<{ id: string; name: string; color: string; source: string }>
  >();
  for (const label of labelsData) {
    if (label.taskId) {
      if (!shouldIncludeTaskLabel(label.source, boardIsRepoSynced)) {
        continue;
      }
      if (!taskLabelsMap.has(label.taskId)) {
        taskLabelsMap.set(label.taskId, []);
      }
      taskLabelsMap.get(label.taskId)?.push({
        id: label.id,
        name: label.name,
        color: label.color,
        source: label.source,
      });
    }
  }

  const taskExternalLinksMap = new Map<
    string,
    Array<{
      id: string;
      taskId: string;
      // #265: null for a manually added resource link, which has no integration.
      integrationId: string | null;
      resourceType: string;
      externalId: string;
      url: string;
      title: string | null;
      metadata: Record<string, unknown> | null;
    }>
  >();
  for (const externalLink of externalLinksData) {
    if (!shown?.link(externalLink)) continue;
    if (!taskExternalLinksMap.has(externalLink.taskId)) {
      taskExternalLinksMap.set(externalLink.taskId, []);
    }
    taskExternalLinksMap.get(externalLink.taskId)?.push({
      ...externalLink,
      metadata: externalLink.metadata
        ? JSON.parse(externalLink.metadata)
        : null,
    });
  }

  const taskRepoLinksMap = new Map<
    string,
    Array<{
      id: string;
      itemType: "issues" | "pull-requests";
      number: number;
      title: string;
      url: string;
      syncEnabled: boolean;
    }>
  >();
  for (const link of repoLinksData) {
    if (!shown?.item(link)) continue;
    const isIssue = link.issueNumber != null;
    const number = isIssue ? link.issueNumber : link.pullRequestNumber;
    const title = isIssue ? link.issueTitle : link.pullRequestTitle;
    const url = isIssue ? link.issueUrl : link.pullRequestUrl;
    // A dangling left join is not a resource and must not become an "#0" row.
    if (number == null || !url) continue;

    const links = taskRepoLinksMap.get(link.taskId) ?? [];
    links.push({
      id: link.id,
      itemType: isIssue ? "issues" : "pull-requests",
      number,
      title: title ?? "",
      url,
      syncEnabled: link.syncEnabled,
    });
    taskRepoLinksMap.set(link.taskId, links);
  }

  const taskFlagsMap = new Map<string, Array<(typeof activeFlags)[number]>>();
  for (const flag of activeFlags) {
    const flags = taskFlagsMap.get(flag.taskId) ?? [];
    flags.push(flag);
    taskFlagsMap.set(flag.taskId, flags);
  }

  const boardColumns = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        name: string;
        slug: string;
        icon: string | null;
        isFinal: boolean;
      }>`SELECT name, slug, icon, is_final AS "isFinal" FROM "column"
        WHERE board_id = ${boardId} ORDER BY position`,
    ),
  );

  // A "subtask" relation points parent -> child, so a task's parent is the
  // SOURCE of a relation that targets it. Board and list views need this to
  // group children under their parent without a request per card.
  const parentRelations =
    taskIds.length > 0
      ? await runSql(
          Effect.flatMap(
            SqlClient,
            (sql) => sql<{
              childId: string;
              parentId: string;
              parentNumber: number | null;
              parentTitle: string;
              parentStatus: string;
              boardId: string;
              isPublic: boolean | null;
            }>`SELECT relation.target_task_id AS "childId",
                parent.id AS "parentId", parent.number AS "parentNumber",
                parent.title AS "parentTitle", parent.status AS "parentStatus",
                board.id AS "boardId", board.is_public AS "isPublic"
              FROM task_relation relation
              JOIN task parent ON relation.source_task_id = parent.id
              JOIN board ON parent.board_id = board.id
              WHERE relation.relation_type = 'subtask'
                AND parent.deleted_at IS NULL
                AND board.organization_id = ${board.organizationId}
                AND relation.target_task_id IN ${sql.in(taskIds)}`,
          ),
        )
      : [];

  // The parent may be on another board, which the viewer need not see.
  const visibleParents = viewerId
    ? await onVisibleBoards(viewerId, board.organizationId, parentRelations)
    : parentRelations.filter((relation) => relation.isPublic);

  const parentByChildId = new Map(
    visibleParents.map((relation) => [
      relation.childId,
      {
        id: relation.parentId,
        number: relation.parentNumber,
        title: relation.parentTitle,
        status: relation.parentStatus,
      },
    ]),
  );

  const withRelations = (task: (typeof paginatedTasks)[number]) => ({
    ...task,
    labels: taskLabelsMap.get(task.id) || [],
    externalLinks: taskExternalLinksMap.get(task.id) || [],
    repoLinks: taskRepoLinksMap.get(task.id) || [],
    flags: taskFlagsMap.get(task.id) || [],
    parentTask: parentByChildId.get(task.id) ?? null,
  });

  /*
    #226: archival is orthogonal to status. Archived tasks are excluded from
    every Kanban column and from Planned — "Archived tickets isn't shown
    anywhere other than Backlog dropdown" — while KEEPING their real status, so
    an archived In Progress ticket is still In Progress when restored.
  */
  const isArchived = (task: { archivedAt?: Date | null }) =>
    task.archivedAt != null;

  const columns = boardColumns.map((column) => ({
    id: column.slug,
    slug: column.slug,
    name: column.name,
    icon: column.icon,
    isFinal: column.isFinal,
    tasks: paginatedTasks
      .filter((task) => task.status === column.slug && !isArchived(task))
      .map(withRelations),
  }));

  // The backlog's archived dropdown: the ONLY surface that shows these.
  const archivedTasks = paginatedTasks.filter(isArchived).map(withRelations);

  const plannedTasks = paginatedTasks
    .filter((task) => task.status === "planned" && !isArchived(task))
    .map(withRelations);

  const triageTasks = paginatedTasks
    .filter((task) => task.status === "triage" && !isArchived(task))
    .map(withRelations);

  return {
    data: {
      id: board.id,
      name: board.name,
      slug: board.slug,
      icon: board.icon,
      description: board.description,
      isPublic: board.isPublic,
      organizationId: board.organizationId,
      defaultAssigneeId: board.defaultAssigneeId,
      defaultAssigneeTeamId: board.defaultAssigneeTeamId,
      orgPrivilege: board.orgPrivilege,
      taskStatusOrder: board.taskStatusOrder,
      backlogStatusOrder: board.backlogStatusOrder,
      subtaskDepthLimit: board.subtaskDepthLimit,
      columns,

      archivedTasks,
      plannedTasks,
      // #226: Triage is a backlog section of its own, above Planned.
      triageTasks,
    },
    pagination: usePagination
      ? {
          total,
          page,
          pageSize,
          totalPages: Math.max(1, Math.ceil(total / pageSize)),
        }
      : {
          total,
          page: 1,
          pageSize: total,
          totalPages: 1,
        },
  };
}

export default getTasks;
