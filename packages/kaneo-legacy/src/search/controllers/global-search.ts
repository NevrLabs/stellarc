import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { Statement } from "effect/sql/Statement";
import { runSql } from "../../database/effect-sql";
import { requireResourcePrivilege } from "../../resource-access";

type SearchParams = {
  query: string;
  userEmail?: string;
  userId?: string;
  type?:
    | "all"
    | "tasks"
    | "boards"
    | "organizations"
    | "comments"
    | "activities"
    | "repositories"
    | "issues"
    | "pullRequests";
  organizationId?: string;
  /** For an agent's key: it works in this organization and in no other. */
  onlyOrganizationId?: string;
  boardId?: string;
  limit?: number;
};

type SearchResult = {
  id: string;
  type:
    | "task"
    | "board"
    | "organization"
    | "comment"
    | "activity"
    | "repository"
    | "issue"
    | "pull_request";
  title: string;
  description?: string;
  content?: string;
  boardId?: string;
  boardName?: string;
  organizationId?: string;
  organizationName?: string;
  userId?: string;
  userName?: string;
  createdAt: Date;
  relevanceScore: number;
  taskNumber?: number;
  boardSlug?: string;
  priority?: string;
  status?: string;
  repoId?: string;
  repoOwner?: string;
  repoName?: string;
  repoProvider?: string;
  itemNumber?: number;
  state?: string;
  url?: string;
};

const find = <A>(statement: (sql: SqlClient) => Statement<A>) =>
  runSql(Effect.flatMap(SqlClient, statement));

type TaskHit = {
  id: string;
  title: string;
  description: string | null;
  boardId: string;
  boardName: string;
  boardSlug: string;
  organizationId: string;
  organizationName: string;
  userId: string | null;
  userName: string | null;
  createdAt: Date;
  taskNumber: number | null;
  priority: string | null;
  status: string;
};
/** What a task's hit shows. Constants, here and below, so `sql.literal` may
 * take them: nothing of a request is in them. */
const TASK_HIT = `task.id, task.title, task.description,
  task.board_id AS "boardId", board.name AS "boardName",
  board.slug AS "boardSlug", board.organization_id AS "organizationId",
  organization.name AS "organizationName", task.assignee_id AS "userId",
  "user".name AS "userName", task.created_at AS "createdAt",
  task.number AS "taskNumber", task.priority, task.status`;
const TASK_SOURCE = `task LEFT JOIN board ON task.board_id = board.id
  LEFT JOIN organization ON board.organization_id = organization.id
  LEFT JOIN "user" ON task.assignee_id = "user".id`;

type RepoItemHit = {
  id: string;
  number: number;
  title: string;
  body: string | null;
  state: string;
  url: string;
  authorLogin: string | null;
  createdAt: Date;
  repoId: string;
  repoOwner: string;
  repoName: string;
  repoProvider: string;
  organizationId: string;
  organizationName: string;
  relevanceScore: number;
};

function toDisplayCase(value: string) {
  return value
    .replace(/[-_]/g, " ")
    .split(" ")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

function getActivitySearchContent(
  type: string,
  content: string | null,
  eventData: unknown,
) {
  if (content) return content;
  if (!eventData || typeof eventData !== "object" || Array.isArray(eventData)) {
    return undefined;
  }

  const data = eventData as Record<string, unknown>;

  switch (type) {
    case "status_changed":
      return `changed status from ${toDisplayCase(String(data.oldStatus ?? ""))} to ${toDisplayCase(String(data.newStatus ?? ""))}`;
    case "priority_changed":
      return `changed priority from ${toDisplayCase(String(data.oldPriority ?? ""))} to ${toDisplayCase(String(data.newPriority ?? ""))}`;
    case "unassigned":
      return "unassigned the ticket";
    case "assignee_changed":
      return data.isSelfAssigned
        ? "assigned the ticket to themselves"
        : `assigned the ticket to ${String(data.newAssignee ?? "someone")}`;
    case "due_date_changed":
      if (!data.newDueDate) {
        return "cleared the due date";
      }
      if (!data.oldDueDate) {
        return `set due date to ${String(data.newDueDate)}`;
      }
      return `changed due date from ${String(data.oldDueDate)} to ${String(data.newDueDate)}`;
    case "title_changed":
      return `changed title from "${String(data.oldTitle ?? "")}" to "${String(data.newTitle ?? "")}"`;
    case "task":
      return "created the ticket";
    default:
      return undefined;
  }
}

async function globalSearch(params: SearchParams): Promise<{
  results: SearchResult[];
  totalCount: number;
  searchQuery: string;
}> {
  const {
    query,
    userId,
    userEmail,
    type = "all",
    organizationId,
    onlyOrganizationId,
    boardId,
    limit = 20,
  } = params;

  let resolvedUserId = userId;
  if (!resolvedUserId && userEmail) {
    const [user] = await find(
      (sql) => sql<{ id: string }>`SELECT id FROM "user"
        WHERE email = ${userEmail} LIMIT 1`,
    );
    resolvedUserId = user?.id;
  }

  if (!resolvedUserId) {
    return { results: [], totalCount: 0, searchQuery: query };
  }

  const userOrganizations = await find(
    (sql) => sql<{ organizationId: string }>`
      SELECT organization_id AS "organizationId" FROM organization_member
      WHERE user_id = ${resolvedUserId}`,
  );

  const accessibleOrganizationIds = userOrganizations
    .map((w) => w.organizationId)
    .filter((id) => !onlyOrganizationId || id === onlyOrganizationId);

  if (accessibleOrganizationIds.length === 0) {
    return { results: [], totalCount: 0, searchQuery: query };
  }

  const results: SearchResult[] = [];
  const searchPattern = `%${query.toLowerCase()}%`;

  // The organization that was asked for, which the route has checked, or all of
  // the person's own.
  const inOrganization = (sql: SqlClient, table: "board" | "repo") =>
    organizationId
      ? sql`${sql(table)}.organization_id = ${organizationId}`
      : sql`${sql(table)}.organization_id = ANY(${accessibleOrganizationIds})`;
  const onBoard = (sql: SqlClient) =>
    boardId ? sql`AND task.board_id = ${boardId}` : sql``;

  // Matches "#12" or a bare number so issue/PR numbers are directly searchable.
  const issueNumberMatch = query.trim().match(/^#?(\d+)$/);
  const searchedNumber = issueNumberMatch?.[1]
    ? Number.parseInt(issueNumberMatch[1], 10)
    : undefined;

  // Check if query matches short-id pattern (e.g. "DEP-23")
  const shortIdMatch = query.match(/^([A-Za-z][\w-]*)-(\d+)$/);

  if (type === "all" || type === "tasks") {
    const seenTaskIds = new Set<string>();

    // If query matches short-id pattern, look up by board slug + task number first
    if (shortIdMatch?.[1] && shortIdMatch[2]) {
      const slug = shortIdMatch[1];
      const numberStr = shortIdMatch[2];
      const taskNumber = Number.parseInt(numberStr, 10);

      const shortIdTasks = await find(
        (sql) => sql<TaskHit>`SELECT ${sql.literal(TASK_HIT)}
          FROM ${sql.literal(TASK_SOURCE)}
          WHERE ${inOrganization(sql, "board")} ${onBoard(sql)}
            AND board.slug ILIKE ${slug}
            AND task.number = ${PgTypes.int4(taskNumber)}
            AND task.deleted_at IS NULL
          LIMIT 1`,
      );

      for (const task of shortIdTasks) {
        seenTaskIds.add(task.id);
        results.push({
          id: task.id,
          type: "task",
          title: task.title,
          description: task.description || undefined,
          boardId: task.boardId,
          boardName: task.boardName || undefined,
          boardSlug: task.boardSlug || undefined,
          organizationId: task.organizationId || undefined,
          organizationName: task.organizationName || undefined,
          userId: task.userId || undefined,
          userName: task.userName || undefined,
          createdAt: task.createdAt,
          relevanceScore: 10, // Highest relevance for exact short-id match
          taskNumber: task.taskNumber || undefined,
          priority: task.priority || undefined,
          status: task.status,
        });
      }
    }

    // Also run text search for tasks. `searchedNumber` is set when the query is
    // a bare number or "#78", which lets users find a task by the number shown
    // in the UI. It stays undefined for non-numeric queries like "abc" so plain
    // text search is unaffected.
    const tasks = await find((sql) => {
      const byNumber =
        searchedNumber === undefined
          ? sql`FALSE`
          : sql`task.number = ${PgTypes.int4(searchedNumber)}`;
      return sql<TaskHit & { relevanceScore: number }>`
        SELECT ${sql.literal(TASK_HIT)},
          CASE
            WHEN ${byNumber} THEN 4
            WHEN LOWER(task.title) LIKE ${searchPattern} THEN 3
            WHEN LOWER(task.description) LIKE ${searchPattern} THEN 2
            ELSE 1
          END AS "relevanceScore"
        FROM ${sql.literal(TASK_SOURCE)}
        WHERE ${inOrganization(sql, "board")} ${onBoard(sql)}
          AND task.deleted_at IS NULL
          AND (task.title ILIKE ${searchPattern}
            OR task.description ILIKE ${searchPattern} OR ${byNumber})
        ORDER BY "relevanceScore" DESC, task.created_at DESC
        LIMIT ${limit}`;
    });

    for (const task of tasks) {
      if (seenTaskIds.has(task.id)) continue;
      results.push({
        id: task.id,
        type: "task",
        title: task.title,
        description: task.description || undefined,
        boardId: task.boardId,
        boardName: task.boardName || undefined,
        boardSlug: task.boardSlug || undefined,
        organizationId: task.organizationId || undefined,
        organizationName: task.organizationName || undefined,
        userId: task.userId || undefined,
        userName: task.userName || undefined,
        createdAt: task.createdAt,
        relevanceScore: task.relevanceScore,
        taskNumber: task.taskNumber || undefined,
        priority: task.priority || undefined,
        status: task.status,
      });
    }
  }

  if (type === "all" || type === "boards") {
    const boards = await find(
      (sql) => sql<{
        id: string;
        name: string;
        description: string | null;
        slug: string;
        organizationId: string;
        organizationName: string;
        createdAt: Date;
        relevanceScore: number;
      }>`SELECT board.id, board.name, board.description, board.slug,
          board.organization_id AS "organizationId",
          organization.name AS "organizationName",
          board.created_at AS "createdAt",
          CASE
            WHEN LOWER(board.name) LIKE ${searchPattern} THEN 3
            WHEN LOWER(board.description) LIKE ${searchPattern} THEN 2
            ELSE 1
          END AS "relevanceScore"
        FROM board
          LEFT JOIN organization ON board.organization_id = organization.id
        WHERE ${inOrganization(sql, "board")}
          AND (board.name ILIKE ${searchPattern}
            OR board.description ILIKE ${searchPattern})
        ORDER BY "relevanceScore" DESC, board.created_at DESC
        LIMIT ${limit}`,
    );

    for (const board of boards) {
      results.push({
        id: board.id,
        type: "board",
        title: board.name,
        description: board.description || undefined,
        boardId: board.id,
        boardSlug: board.slug || undefined,
        organizationId: board.organizationId,
        organizationName: board.organizationName || undefined,
        createdAt: board.createdAt,
        relevanceScore: board.relevanceScore,
      });
    }
  }

  if (type === "all" || type === "organizations") {
    // One row for each member, as the old query gave.
    const organizations = await find(
      (sql) => sql<{
        id: string;
        name: string;
        description: string | null;
        createdAt: Date;
        relevanceScore: number;
      }>`SELECT organization.id, organization.name, organization.description,
          organization.created_at AS "createdAt",
          CASE
            WHEN LOWER(organization.name) LIKE ${searchPattern} THEN 3
            WHEN LOWER(organization.description) LIKE ${searchPattern} THEN 2
            ELSE 1
          END AS "relevanceScore"
        FROM organization LEFT JOIN organization_member member
          ON organization.id = member.organization_id
        WHERE organization.id = ANY(${accessibleOrganizationIds})
          AND (organization.name ILIKE ${searchPattern}
            OR organization.description ILIKE ${searchPattern})
        ORDER BY "relevanceScore" DESC, organization.created_at DESC
        LIMIT ${limit}`,
    );

    for (const organization of organizations) {
      results.push({
        id: organization.id,
        type: "organization",
        title: organization.name,
        description: organization.description || undefined,
        organizationId: organization.id,
        organizationName: organization.name,
        createdAt: organization.createdAt,
        relevanceScore: organization.relevanceScore,
      });
    }
  }

  if (type === "all" || type === "comments" || type === "activities") {
    const text = `COALESCE(activity.content, CAST(activity.event_data AS text), '')`;
    const activities = await find(
      (sql) => sql<{
        id: string;
        type: string;
        content: string | null;
        eventData: unknown;
        taskTitle: string;
        taskNumber: number | null;
        boardId: string;
        boardName: string;
        boardSlug: string;
        organizationId: string;
        organizationName: string;
        userId: string | null;
        userName: string | null;
        createdAt: Date;
        relevanceScore: number;
      }>`SELECT activity.id, activity.type, activity.content,
          activity.event_data AS "eventData", task.title AS "taskTitle",
          task.number AS "taskNumber", board.id AS "boardId",
          board.name AS "boardName", board.slug AS "boardSlug",
          board.organization_id AS "organizationId",
          organization.name AS "organizationName",
          activity.user_id AS "userId", "user".name AS "userName",
          activity.created_at AS "createdAt",
          CASE
            WHEN LOWER(${sql.literal(text)}) LIKE ${searchPattern} THEN 2
            ELSE 1
          END AS "relevanceScore"
        FROM activity LEFT JOIN task ON activity.task_id = task.id
          LEFT JOIN board ON task.board_id = board.id
          LEFT JOIN organization ON board.organization_id = organization.id
          LEFT JOIN "user" ON activity.user_id = "user".id
        WHERE ${inOrganization(sql, "board")} ${onBoard(sql)}
          AND (${sql.literal(text)} ILIKE ${searchPattern}
            OR task.title ILIKE ${searchPattern})
          ${type === "comments" ? sql`AND activity.type = 'comment'` : sql``}
        ORDER BY "relevanceScore" DESC, activity.created_at DESC
        LIMIT ${limit}`,
    );

    for (const activity of activities) {
      const isComment = activity.type === "comment";
      const activityContent = getActivitySearchContent(
        activity.type,
        activity.content,
        activity.eventData,
      );
      results.push({
        id: activity.id,
        type: isComment ? "comment" : "activity",
        title: isComment
          ? `Comment on ${activity.taskTitle || "task"}`
          : `${activity.type} on ${activity.taskTitle || "task"}`,
        content: activityContent,
        boardId: activity.boardId || undefined,
        boardName: activity.boardName || undefined,
        boardSlug: activity.boardSlug || undefined,
        organizationId: activity.organizationId || undefined,
        organizationName: activity.organizationName || undefined,
        userId: activity.userId || undefined,
        userName: activity.userName || undefined,
        createdAt: activity.createdAt,
        relevanceScore: activity.relevanceScore,
        taskNumber: activity.taskNumber || undefined,
      });
    }
  }

  if (type === "all" || type === "repositories") {
    const repos = await find(
      (sql) => sql<{
        id: string;
        owner: string;
        name: string;
        provider: string;
        description: string | null;
        url: string;
        organizationId: string;
        organizationName: string;
        createdAt: Date;
        relevanceScore: number;
      }>`SELECT repo.id, repo.owner, repo.name, repo.provider, repo.description,
          repo.url, repo.organization_id AS "organizationId",
          organization.name AS "organizationName",
          repo.created_at AS "createdAt",
          CASE
            WHEN LOWER(repo.name) LIKE ${searchPattern} THEN 3
            WHEN LOWER(repo.owner) LIKE ${searchPattern} THEN 2
            ELSE 1
          END AS "relevanceScore"
        FROM repo
          LEFT JOIN organization ON repo.organization_id = organization.id
        WHERE ${inOrganization(sql, "repo")}
          AND (repo.name ILIKE ${searchPattern}
            OR repo.owner ILIKE ${searchPattern}
            OR repo.description ILIKE ${searchPattern}
            OR repo.owner || '/' || repo.name ILIKE ${searchPattern})
        ORDER BY "relevanceScore" DESC, repo.created_at DESC
        LIMIT ${limit}`,
    );

    for (const repo of repos) {
      results.push({
        id: repo.id,
        type: "repository",
        title: `${repo.owner}/${repo.name}`,
        description: repo.description || undefined,
        organizationId: repo.organizationId,
        organizationName: repo.organizationName || undefined,
        createdAt: repo.createdAt,
        relevanceScore: repo.relevanceScore,
        repoId: repo.id,
        repoOwner: repo.owner,
        repoName: repo.name,
        repoProvider: repo.provider,
        url: repo.url,
      });
    }
  }

  /** Issues and pull requests are searched alike. */
  const findRepoItems = (table: "repo_issue" | "repo_pull_request") =>
    find((sql) => {
      const byNumber =
        searchedNumber === undefined
          ? sql`FALSE`
          : sql`item.number = ${PgTypes.int4(searchedNumber)}`;
      return sql<RepoItemHit>`SELECT item.id, item.number, item.title,
          item.body, item.state, item.url, item.author_login AS "authorLogin",
          item.created_at AS "createdAt", repo.id AS "repoId",
          repo.owner AS "repoOwner", repo.name AS "repoName",
          repo.provider AS "repoProvider",
          repo.organization_id AS "organizationId",
          organization.name AS "organizationName",
          CASE
            WHEN ${byNumber} THEN 4
            WHEN LOWER(item.title) LIKE ${searchPattern} THEN 3
            WHEN LOWER(item.body) LIKE ${searchPattern} THEN 2
            ELSE 1
          END AS "relevanceScore"
        FROM ${sql(table)} item JOIN repo ON item.repo_id = repo.id
          LEFT JOIN organization ON repo.organization_id = organization.id
        WHERE ${inOrganization(sql, "repo")}
          AND (item.title ILIKE ${searchPattern}
            OR item.body ILIKE ${searchPattern} OR ${byNumber})
        ORDER BY "relevanceScore" DESC, item.created_at DESC
        LIMIT ${limit}`;
    });

  if (type === "all" || type === "issues") {
    const issues = await findRepoItems("repo_issue");

    for (const issue of issues) {
      results.push({
        id: issue.id,
        type: "issue",
        title: `#${issue.number} ${issue.title}`,
        description: issue.body || undefined,
        organizationId: issue.organizationId,
        organizationName: issue.organizationName || undefined,
        userName: issue.authorLogin || undefined,
        createdAt: issue.createdAt,
        relevanceScore: issue.relevanceScore,
        repoId: issue.repoId,
        repoOwner: issue.repoOwner,
        repoName: issue.repoName,
        repoProvider: issue.repoProvider,
        itemNumber: issue.number,
        state: issue.state,
        url: issue.url,
      });
    }
  }

  if (type === "all" || type === "pullRequests") {
    const pullRequests = await findRepoItems("repo_pull_request");

    for (const pullRequest of pullRequests) {
      results.push({
        id: pullRequest.id,
        type: "pull_request",
        title: `#${pullRequest.number} ${pullRequest.title}`,
        description: pullRequest.body || undefined,
        organizationId: pullRequest.organizationId,
        organizationName: pullRequest.organizationName || undefined,
        userName: pullRequest.authorLogin || undefined,
        createdAt: pullRequest.createdAt,
        relevanceScore: pullRequest.relevanceScore,
        repoId: pullRequest.repoId,
        repoOwner: pullRequest.repoOwner,
        repoName: pullRequest.repoName,
        repoProvider: pullRequest.repoProvider,
        itemNumber: pullRequest.number,
        state: pullRequest.state,
        url: pullRequest.url,
      });
    }
  }

  const privilegeChecks = new Map<string, Promise<boolean>>();
  const visibility = await Promise.all(
    results.map((result) => {
      const resourceType = result.boardId
        ? "board"
        : result.repoId
          ? "repo"
          : null;
      const resourceId = result.boardId ?? result.repoId;
      if (!resourceType || !resourceId || !result.organizationId) {
        return true;
      }

      const key = `${resourceType}:${resourceId}`;
      const existing = privilegeChecks.get(key);
      if (existing) return existing;

      const check = requireResourcePrivilege({
        organizationId: result.organizationId,
        resourceType,
        resourceId,
        userId: resolvedUserId,
        required: "view",
      });
      privilegeChecks.set(key, check);
      return check;
    }),
  );
  const filteredResults = results.filter((_, index) => visibility[index]);

  filteredResults.sort((a, b) => {
    if (a.relevanceScore !== b.relevanceScore) {
      return b.relevanceScore - a.relevanceScore;
    }
    return b.createdAt.getTime() - a.createdAt.getTime();
  });

  const finalResults = filteredResults.slice(0, limit);

  return {
    results: finalResults,
    totalCount: filteredResults.length,
    searchQuery: query,
  };
}

export default globalSearch;
