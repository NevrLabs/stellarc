import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import { REPO_PULL_REQUEST, type RepoPullRequestRow } from "../rows";
import getRepo from "./get-repo";

type ListRepoPullRequestsOptions = {
  state?: "open" | "closed" | "merged" | "all";
  page?: number;
  limit?: number;
};

async function listRepoPullRequests(
  repoId: string,
  organizationId: string,
  options: ListRepoPullRequestsOptions = {},
) {
  // Scopes the whole query to the caller's organization — throws 404 when the
  // repo belongs to another organization.
  await getRepo(repoId, organizationId);

  const state = options.state ?? "all";
  const page = options.page && options.page > 0 ? options.page : 1;
  const pageSize =
    options.limit && options.limit > 0 ? Math.min(options.limit, 100) : 50;
  const offset = (page - 1) * pageSize;

  return runSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const where = sql`repo_id = ${repoId}
        ${state === "all" ? sql`` : sql`AND state = ${state}`}`;
      const [counted] = yield* sql<{ total: number }>`
        SELECT count(*)::int AS total FROM repo_pull_request WHERE ${where}`;
      const total = counted?.total ?? 0;
      // As text, so that PostgreSQL refuses a fraction and does not round it.
      const pullRequests = yield* sql<RepoPullRequestRow>`
        SELECT ${sql.literal(REPO_PULL_REQUEST)} FROM repo_pull_request WHERE ${where}
        ORDER BY number DESC LIMIT ${String(pageSize)} OFFSET ${String(offset)}`;
      return {
        data: pullRequests,
        pagination: {
          total,
          page,
          pageSize,
          totalPages: Math.max(1, Math.ceil(total / pageSize)),
        },
      };
    }),
  );
}

export default listRepoPullRequests;
