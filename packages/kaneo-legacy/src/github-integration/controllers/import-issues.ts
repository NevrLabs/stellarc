import { createId } from "@paralleldrive/cuid2";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { now } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import type { GitHubConfig } from "../../plugins/github/config";
import { installationClient } from "../../plugins/github/services/connections";
import { createTaskOfIssue } from "../../plugins/github/services/issue-task";
import {
  createExternalLinkOnce,
  findExternalLink,
} from "../../plugins/github/services/link-manager";
import { findTaskByNumber } from "../../plugins/github/services/task-service";
import { extractTaskNumber } from "../../plugins/github/utils/branch-matcher";
import {
  extractIssuePriority,
  extractIssueStatus,
} from "../../plugins/github/utils/extract-priority";
import { formatTaskDescriptionFromIssue } from "../../plugins/github/utils/format";
import { decided } from "../../utils/decided";
import { notConnected } from "../installations";
import { findGithubIntegration } from "../rows";

type Client = NonNullable<Awaited<ReturnType<typeof installationClient>>>;

type ImportResult = {
  imported: number;
  updated: number;
  skipped: number;
  errors?: string[];
};

type GitHubIssue = {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  state: string;
  labels: Array<{ name?: string; color?: string } | string>;
  user: { login: string; avatar_url: string } | null;
  pull_request?: unknown;
};

type GitHubComment = {
  id: number;
  body: string;
  html_url: string;
  user: { login: string; avatar_url: string } | null;
  created_at: string;
};

type GitHubPullRequest = {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  state: string;
  head: { ref: string };
  user: { login: string; avatar_url: string } | null;
};

export async function importIssues(boardId: string): Promise<ImportResult> {
  const errors: string[] = [];
  let imported = 0;
  let updated = 0;
  let skipped = 0;

  const [project] = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        Schema.Struct({ organizationId: Schema.String, slug: Schema.String }),
        sql`SELECT organization_id AS "organizationId", slug FROM board
          WHERE id = ${boardId}`,
      ),
    ),
  );

  if (!project) {
    throw new HTTPException(404, { message: "Board not found" });
  }

  const integration = await findGithubIntegration(boardId);

  if (!integration) {
    throw new HTTPException(404, { message: "GitHub integration not found" });
  }

  if (!integration.isActive) {
    throw new HTTPException(400, {
      message: "GitHub integration is not active",
    });
  }

  const config = JSON.parse(integration.config) as GitHubConfig;

  if (!config.installationId) {
    throw new HTTPException(400, {
      message: "GitHub installation ID not configured",
    });
  }

  const octokit = await installationClient(project.organizationId, config);
  if (!octokit) {
    throw notConnected(config.repositoryOwner);
  }

  const allIssues: GitHubIssue[] = [];
  let page = 1;
  const perPage = 100;

  while (true) {
    const { data: issues } = await octokit.rest.issues.listForRepo({
      owner: config.repositoryOwner,
      repo: config.repositoryName,
      state: "open",
      per_page: perPage,
      page,
    });

    if (issues.length === 0) break;

    const issuesOnly = issues.filter(
      (issue) => !issue.pull_request,
    ) as GitHubIssue[];
    allIssues.push(...issuesOnly);

    if (issues.length < perPage) break;
    page++;
  }

  for (const issue of allIssues) {
    try {
      const result = await importSingleIssue(
        issue,
        integration.id,
        boardId,
        // #147: the column is organizationId; `workspaceId` is a stale name
        // from an older schema and was a type error on this path.
        project.organizationId,
        config,
        octokit,
      );

      if (result === "imported") {
        imported++;
      } else if (result === "updated") {
        updated++;
      } else {
        skipped++;
      }
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      errors.push(`Issue #${issue.number}: ${errorMessage}`);
    }
  }

  const allPRs: GitHubPullRequest[] = [];
  page = 1;

  while (true) {
    const { data: pulls } = await octokit.rest.pulls.list({
      owner: config.repositoryOwner,
      repo: config.repositoryName,
      state: "open",
      per_page: perPage,
      page,
    });

    if (pulls.length === 0) break;

    allPRs.push(...(pulls as GitHubPullRequest[]));

    if (pulls.length < perPage) break;
    page++;
  }

  for (const pr of allPRs) {
    try {
      await linkPullRequestToTask(
        pr,
        integration.id,
        boardId,
        project.slug,
        config,
      );
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      errors.push(`PR #${pr.number}: ${errorMessage}`);
    }
  }

  return {
    imported,
    updated,
    skipped,
    ...(errors.length > 0 ? { errors } : {}),
  };
}

async function importSingleIssue(
  issue: GitHubIssue,
  integrationId: string,
  boardId: string,
  workspaceId: string,
  config: GitHubConfig,
  octokit: Client,
): Promise<"imported" | "updated" | "skipped"> {
  const existingLink = await findExternalLink(
    integrationId,
    "issue",
    issue.number.toString(),
  );

  const priority = extractIssuePriority(issue.labels);
  const status = extractIssueStatus(issue.labels);

  if (existingLink) {
    // Only while the task is in the organization of the board: it keeps its
    // link when it moves away.
    const [updated] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) =>
          sql`UPDATE task SET ${sql.update({
            title: issue.title,
            description: formatTaskDescriptionFromIssue(issue.body),
            ...(priority && { priority }),
            ...(status && { status }),
            updated_at: now(),
          })} WHERE id = ${existingLink.taskId} AND board_id IN (
              SELECT id FROM board WHERE organization_id = ${workspaceId})
          RETURNING id`,
      ),
    );
    if (!updated) return "skipped";

    await importLabelsForTask(issue.labels, existingLink.taskId, workspaceId);

    await importCommentsForTask(
      issue.number,
      existingLink.taskId,
      config,
      octokit,
    );

    return "updated";
  }

  const createdTask = await createTaskOfIssue({
    boardId,
    title: issue.title,
    description: formatTaskDescriptionFromIssue(issue.body),
    status: status || "to-do",
    inColumn: false,
    priority,
    link: {
      integrationId,
      resourceType: "issue",
      externalId: issue.number.toString(),
      url: issue.html_url,
      title: issue.title,
      metadata: {
        state: issue.state,
        createdFrom: "github-import",
        author: issue.user?.login,
      },
    },
  });

  // A webhook, or another import, was faster.
  if (!createdTask) return "skipped";

  await importLabelsForTask(issue.labels, createdTask.id, workspaceId);

  await importCommentsForTask(issue.number, createdTask.id, config, octokit);

  return "imported";
}

async function importLabelsForTask(
  issueLabels: GitHubIssue["labels"],
  taskId: string,
  workspaceId: string,
): Promise<void> {
  const nonSystemLabels = issueLabels
    .map((label) => {
      if (typeof label === "string") {
        return { name: label, color: "#6B7280" };
      }
      return {
        name: label.name,
        color: label.color ? `#${label.color}` : "#6B7280",
      };
    })
    .filter(
      (label) =>
        label.name &&
        !label.name.startsWith("priority:") &&
        !label.name.startsWith("status:"),
    ) as Array<{ name: string; color: string }>;

  for (const labelData of nonSystemLabels) {
    await runSql(
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const [onTask] = yield* sql`SELECT id FROM label
          WHERE task_id = ${taskId} AND name = ${labelData.name} LIMIT 1`;
        if (onTask) return;
        const [known] = yield* sql<{ color: string }>`SELECT color FROM label
          WHERE organization_id = ${workspaceId} AND name = ${labelData.name}
          LIMIT 1`;
        // #147: labels that arrive with an imported issue are repo-owned.
        // Labels created inside Kaneo keep the column default ("kaneo").
        yield* sql`INSERT INTO label
            (id, name, color, task_id, organization_id, source)
          VALUES (${createId()}, ${labelData.name},
            ${known?.color || labelData.color}, ${taskId}, ${workspaceId},
            'repo')
          ON CONFLICT (task_id, name) DO NOTHING`;
      }),
    );
  }
}

async function importCommentsForTask(
  issueNumber: number,
  taskId: string,
  config: GitHubConfig,
  octokit: Client,
): Promise<void> {
  const allComments: GitHubComment[] = [];
  let page = 1;
  const perPage = 100;

  while (true) {
    const { data: comments } = await octokit.rest.issues.listComments({
      owner: config.repositoryOwner,
      repo: config.repositoryName,
      issue_number: issueNumber,
      per_page: perPage,
      page,
    });

    if (comments.length === 0) break;

    allComments.push(...(comments as GitHubComment[]));

    if (comments.length < perPage) break;
    page++;
  }

  const existingActivities = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ externalUrl: string | null }>`
        SELECT external_url AS "externalUrl" FROM activity
        WHERE task_id = ${taskId} AND external_source = 'github'`,
    ),
  );

  const existingExternalUrls = new Set(
    existingActivities.map((a) => a.externalUrl),
  );

  for (const comment of allComments) {
    const username = comment.user?.login ?? "";
    if (username.endsWith("[bot]")) {
      continue;
    }

    if (existingExternalUrls.has(comment.html_url)) {
      continue;
    }

    await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql`INSERT INTO activity (id, task_id, type, content,
            external_user_name, external_user_avatar, external_source,
            external_url)
          VALUES (${createId()}, ${taskId}, 'comment', ${comment.body},
            ${comment.user?.login ?? "Unknown"},
            ${comment.user?.avatar_url ?? null}, 'github', ${comment.html_url})
          ON CONFLICT (task_id, external_source, external_url) DO NOTHING`,
      ),
    );
  }
}

async function linkPullRequestToTask(
  pr: GitHubPullRequest,
  integrationId: string,
  boardId: string,
  boardSlug: string,
  config: GitHubConfig,
): Promise<void> {
  const taskNumber = extractTaskNumber(
    pr.head.ref,
    pr.title,
    pr.body ?? undefined,
    config,
    boardSlug,
  );

  if (!taskNumber) {
    return;
  }

  const task = await findTaskByNumber(boardId, taskNumber);

  if (!task) {
    return;
  }

  await createExternalLinkOnce({
    taskId: task.id,
    integrationId,
    resourceType: "pull_request",
    externalId: pr.number.toString(),
    url: pr.html_url,
    title: pr.title,
    metadata: {
      state: pr.state,
      branch: pr.head.ref,
      author: pr.user?.login,
    },
  });
}
