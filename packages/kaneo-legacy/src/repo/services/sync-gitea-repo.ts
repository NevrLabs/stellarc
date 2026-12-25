import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { giteaFetch } from "../../plugins/gitea/utils/gitea-api";
import { findRepo, type RepoRow, requireSameRepo } from "../rows";
import { markSynced, mirrorIssue, mirrorPullRequest } from "./mirror";

/**
 * Mirror a Gitea repository's issues and pull requests into repo_issue /
 * repo_pull_request.
 *
 * Gitea exposes a GitHub-compatible-ish REST API but authenticates with a
 * per-instance access token against a self-hosted base URL, so it can't reuse
 * the GitHub App client. As with GitHub, this is a pure mirror — no tasks,
 * boards or columns are touched.
 */

type GiteaRepoConfig = {
  baseUrl?: string;
  accessToken?: string;
};

function toDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function normalizeLabels(
  labels: Array<{ name?: string | null; color?: string | null }> | undefined,
): Array<{ name: string; color?: string }> {
  if (!Array.isArray(labels)) return [];
  return labels
    .filter((l) => Boolean(l?.name))
    .map((l) => ({
      name: l.name as string,
      color: l.color ?? undefined,
    }));
}

export function readConfig(repo: RepoRow): { baseUrl: string; token: string } {
  const cfg = (repo.config ?? {}) as GiteaRepoConfig;
  if (!cfg.baseUrl || !cfg.accessToken) {
    throw new Error(
      `Repo ${repo.owner}/${repo.name} is missing baseUrl or accessToken in config`,
    );
  }
  return { baseUrl: cfg.baseUrl, token: cfg.accessToken };
}

async function giteaGetAll(
  baseUrl: string,
  token: string,
  path: string,
  params: Record<string, string>,
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  const limit = 50;

  for (let page = 1; page <= 100; page++) {
    const qs = new URLSearchParams({
      ...params,
      page: String(page),
      limit: String(limit),
    });
    // Asks public addresses only, follows no redirect, and its error does not
    // repeat what came back: whoever connects a repository chooses the address.
    const batch = await giteaFetch<Array<Record<string, unknown>>>(
      baseUrl,
      token,
      `${path}?${qs.toString()}`,
    );
    // Nothing at all is no empty list: the mirror would count as up to date.
    if (batch === undefined) throw new Error("Gitea sent an empty answer");
    if (!Array.isArray(batch) || batch.length === 0) break;
    out.push(...batch);
    if (batch.length < limit) break;
  }

  return out;
}

/** Whoever connects a repository need not give its id. It is kept before the
 * first content, never after: that may be from another one that had the name. */
async function learnId(repo: RepoRow, found: number): Promise<string | null> {
  const [known] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ externalId: string }>`UPDATE repo
        SET external_id = coalesce(external_id, ${String(found)})
        WHERE id = ${repo.id} AND name = ${repo.name}
          AND (external_id IS NOT NULL OR NOT EXISTS (
            SELECT 1 FROM repo_issue WHERE repo_id = ${repo.id}
            UNION ALL
            SELECT 1 FROM repo_pull_request WHERE repo_id = ${repo.id}))
        RETURNING external_id AS "externalId"`,
    ),
  );
  return known?.externalId ?? null;
}

export async function syncGiteaRepo(repoId: string): Promise<{
  issues: number;
  pullRequests: number;
}> {
  const repo = await findRepo(repoId);

  if (!repo) {
    throw new Error("Repo not found");
  }
  if (repo.provider !== "gitea") {
    throw new Error(`Repo ${repoId} is not a Gitea repo`);
  }

  const { baseUrl, token } = readConfig(repo);
  const slug = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;

  const found = await giteaFetch<{ id?: number }>(baseUrl, token, slug);
  if (found?.id === undefined) throw new Error("Gitea did not say which it is");
  const externalId = repo.externalId ?? (await learnId(repo, found.id));
  if (externalId !== null) requireSameRepo({ ...repo, externalId }, found.id);

  // Gitea's /issues endpoint also returns PRs; filter them out via `pull_request`.
  const rawIssues = await giteaGetAll(baseUrl, token, `${slug}/issues`, {
    state: "all",
    type: "issues",
  });

  let issueCount = 0;
  for (const item of rawIssues) {
    if (item.pull_request) continue;

    await mirrorIssue({
      repoId: repo.id,
      number: item.number as number,
      externalId: item.id != null ? String(item.id) : null,
      title: (item.title as string) ?? "",
      body: (item.body as string | null) ?? null,
      state: (item.state as string) ?? "open",
      authorLogin: (item.user as { login?: string } | null)?.login ?? null,
      authorAvatarUrl:
        (item.user as { avatar_url?: string } | null)?.avatar_url ?? null,
      assigneeLogins: Array.isArray(item.assignees)
        ? (item.assignees as Array<{ login?: string }>)
            .map((a) => a?.login)
            .filter((x): x is string => Boolean(x))
        : [],
      labels: normalizeLabels(
        item.labels as Array<{ name?: string; color?: string }> | undefined,
      ),
      commentCount: (item.comments as number) ?? 0,
      url: (item.html_url as string) ?? "",
      externalCreatedAt: toDate(item.created_at as string),
      externalUpdatedAt: toDate(item.updated_at as string),
      closedAt: toDate(item.closed_at as string | null),
    });
    issueCount++;
  }

  const rawPulls = await giteaGetAll(baseUrl, token, `${slug}/pulls`, {
    state: "all",
  });

  let prCount = 0;
  for (const item of rawPulls) {
    const mergedAt = toDate(item.merged_at as string | null);
    const state = mergedAt ? "merged" : ((item.state as string) ?? "open");

    await mirrorPullRequest({
      repoId: repo.id,
      number: item.number as number,
      externalId: item.id != null ? String(item.id) : null,
      title: (item.title as string) ?? "",
      body: (item.body as string | null) ?? null,
      state,
      isDraft: Boolean(item.draft),
      authorLogin: (item.user as { login?: string } | null)?.login ?? null,
      authorAvatarUrl:
        (item.user as { avatar_url?: string } | null)?.avatar_url ?? null,
      headBranch: (item.head as { ref?: string } | null)?.ref ?? null,
      baseBranch: (item.base as { ref?: string } | null)?.ref ?? null,
      labels: normalizeLabels(
        item.labels as Array<{ name?: string; color?: string }> | undefined,
      ),
      commentCount: (item.comments as number) ?? 0,
      // Gitea's list has no size of a change.
      additions: null,
      deletions: null,
      changedFiles: null,
      url: (item.html_url as string) ?? "",
      externalCreatedAt: toDate(item.created_at as string),
      externalUpdatedAt: toDate(item.updated_at as string),
      mergedAt,
      closedAt: toDate(item.closed_at as string | null),
    });
    prCount++;
  }

  await markSynced(repo.id);

  // Mirror completion signal — see syncGitHubRepo for rationale.
  await publishEvent("repo.synced", {
    repoId: repo.id,
    organizationId: repo.organizationId,
  });

  return { issues: issueCount, pullRequests: prCount };
}

export async function syncRepo(repoId: string) {
  const repo = await findRepo(repoId);
  if (!repo) throw new Error("Repo not found");

  if (repo.provider === "gitea") {
    return syncGiteaRepo(repoId);
  }
  const { syncGitHubRepo } = await import("./sync-github-repo");
  return syncGitHubRepo(repoId);
}
