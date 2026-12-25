import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { now } from "../../../../../kaneo/src/rows";
import { runSql } from "../../../database/effect-sql";

export type ExternalLinkRow = {
  id: string;
  taskId: string;
  integrationId: string | null;
  resourceType: string;
  externalId: string;
  url: string;
  title: string | null;
  metadata: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type IntegrationRow = {
  id: string;
  boardId: string;
  type: string;
  config: string;
  isActive: boolean | null;
  createdAt: Date;
  updatedAt: Date;
};

/** The columns under the names of the type, for `sql.literal`: a constant, with
 * nothing of a request in it. */
const LINK = `link.id, link.task_id AS "taskId",
  link.integration_id AS "integrationId", link.resource_type AS "resourceType",
  link.external_id AS "externalId", link.url, link.title, link.metadata,
  link.created_at AS "createdAt", link.updated_at AS "updatedAt"`;

export type CreateExternalLinkParams = {
  taskId: string;
  integrationId: string;
  resourceType: "issue" | "pull_request" | "branch";
  externalId: string;
  url: string;
  title?: string | null;
  metadata?: Record<string, unknown>;
};

export type UpdateExternalLinkParams = {
  title?: string | null;
  url?: string;
  metadata?: Record<string, unknown>;
};

const insertLink = (params: CreateExternalLinkParams) =>
  Effect.flatMap(
    SqlClient,
    (sql) => sql<{ id: string }>`INSERT INTO external_link
        (id, task_id, integration_id, resource_type, external_id, url, title,
          metadata)
      VALUES (${createId()}, ${params.taskId}, ${params.integrationId},
        ${params.resourceType}, ${params.externalId}, ${params.url},
        ${params.title ?? null},
        ${params.metadata ? JSON.stringify(params.metadata) : null})
      RETURNING id`,
  );

export async function createExternalLink(
  params: CreateExternalLinkParams,
): Promise<{ id: string }> {
  const [link] = await runSql(insertLink(params));
  if (!link) {
    throw new Error("Failed to create external link");
  }

  return link;
}

/**
 * Links what an integration has not linked yet, after `before` did its part, in
 * one transaction. GitHub may deliver an event twice at the same moment: the
 * two wait for each other at the row of the integration, and the second finds
 * the link. It then does nothing and returns nothing.
 */
export const linkOnce = <A, E>(
  params: CreateExternalLinkParams,
  before: Effect.Effect<A, E, SqlClient>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        // The board first, as when it is deleted, or the two may wait for each
        // other.
        yield* sql`SELECT id FROM board WHERE id = (SELECT board_id
          FROM integration WHERE id = ${params.integrationId}) FOR KEY SHARE`;
        const [integration] = yield* sql`SELECT id FROM integration
          WHERE id = ${params.integrationId} FOR NO KEY UPDATE`;
        if (!integration) return undefined;
        const [known] = yield* sql`SELECT id FROM external_link
          WHERE integration_id = ${params.integrationId}
            AND resource_type = ${params.resourceType}
            AND external_id = ${params.externalId} LIMIT 1`;
        if (known) return undefined;
        const done = yield* before;
        yield* insertLink(params);
        return done;
      }),
    );
  });

/** Whether it was linked now, and not before. */
export async function createExternalLinkOnce(
  params: CreateExternalLinkParams,
): Promise<boolean> {
  return (await runSql(linkOnce(params, Effect.succeed(true)))) ?? false;
}

/** Keep repo-side task visibility in parity with integration bookkeeping: the
 * issue as the organization of the task mirrors it. */
export async function linkTaskToRepoIssue({
  taskId,
  owner,
  repo,
  issueNumber,
}: {
  taskId: string;
  owner: string;
  repo: string;
  issueNumber: number;
}) {
  const [link] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        id: string;
        taskId: string;
        repoIssueId: string | null;
        repoPullRequestId: string | null;
        syncEnabled: boolean;
        syncBrokenAt: Date | null;
        syncBrokenReason: string | null;
        createdAt: Date;
      }>`INSERT INTO task_repo_item_link (id, task_id, repo_issue_id)
        SELECT ${createId()}, task.id, repo_issue.id
        FROM task
          JOIN board ON task.board_id = board.id
          JOIN repo ON repo.organization_id = board.organization_id
            AND repo.provider = 'github'
          JOIN repo_issue ON repo_issue.repo_id = repo.id
        WHERE task.id = ${taskId}
          AND repo.owner = ${owner} AND repo.name = ${repo}
          AND repo_issue.number = ${PgTypes.int4(issueNumber)}
        ON CONFLICT DO NOTHING
        RETURNING id, task_id AS "taskId", repo_issue_id AS "repoIssueId",
          repo_pull_request_id AS "repoPullRequestId",
          sync_enabled AS "syncEnabled", sync_broken_at AS "syncBrokenAt",
          sync_broken_reason AS "syncBrokenReason",
          created_at AS "createdAt"`,
    ),
  );
  return link ?? null;
}

export async function findExternalLink(
  integrationId: string,
  resourceType: string,
  externalId: string,
): Promise<ExternalLinkRow | undefined> {
  const [link] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<ExternalLinkRow>`SELECT ${sql.literal(LINK)}
        FROM external_link link
        WHERE link.integration_id = ${integrationId}
          AND link.resource_type = ${resourceType}
          AND link.external_id = ${externalId}
        LIMIT 1`,
    ),
  );
  return link;
}

export async function findExternalLinkByTaskAndType(
  taskId: string,
  integrationId: string,
  resourceType: string,
): Promise<ExternalLinkRow | undefined> {
  const [link] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<ExternalLinkRow>`SELECT ${sql.literal(LINK)}
        FROM external_link link
        WHERE link.task_id = ${taskId}
          AND link.integration_id = ${integrationId}
          AND link.resource_type = ${resourceType}
        LIMIT 1`,
    ),
  );
  return link;
}

export async function findExternalLinksByTask(
  taskId: string,
): Promise<Array<ExternalLinkRow & { integration: IntegrationRow | null }>> {
  const rows = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<
        ExternalLinkRow & {
          boardId: string;
          type: string;
          config: string;
          isActive: boolean | null;
          integrationCreatedAt: Date;
          integrationUpdatedAt: Date;
        }
      >`SELECT ${sql.literal(LINK)}, integration.board_id AS "boardId",
          integration.type, integration.config,
          integration.is_active AS "isActive",
          integration.created_at AS "integrationCreatedAt",
          integration.updated_at AS "integrationUpdatedAt"
        FROM external_link link
          LEFT JOIN integration ON link.integration_id = integration.id
        WHERE link.task_id = ${taskId}`,
    ),
  );
  return rows.map(
    ({
      boardId,
      type,
      config,
      isActive,
      integrationCreatedAt,
      integrationUpdatedAt,
      ...link
    }) => ({
      ...link,
      integration: link.integrationId
        ? {
            id: link.integrationId,
            boardId,
            type,
            config,
            isActive,
            createdAt: integrationCreatedAt,
            updatedAt: integrationUpdatedAt,
          }
        : null,
    }),
  );
}

export async function updateExternalLink(
  id: string,
  { title, url, metadata }: UpdateExternalLinkParams,
) {
  if (title === undefined && url === undefined && metadata === undefined) {
    return;
  }

  await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) =>
        sql`UPDATE external_link SET ${sql.update({
          ...(title !== undefined && { title }),
          ...(url !== undefined && { url }),
          ...(metadata !== undefined && { metadata: JSON.stringify(metadata) }),
          updated_at: now(),
        })} WHERE id = ${id}`,
    ),
  );
}

export async function createOrUpdateExternalLink(
  params: CreateExternalLinkParams,
) {
  if (await createExternalLinkOnce(params)) return;
  const existing = await findExternalLink(
    params.integrationId,
    params.resourceType,
    params.externalId,
  );
  if (existing) {
    await updateExternalLink(existing.id, {
      title: params.title,
      url: params.url,
      metadata: params.metadata,
    });
  }
}
