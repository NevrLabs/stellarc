import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";

export type InstanceStatus = {
  hasUsers: boolean;
  hasAdmin: boolean;
};

async function getInstanceStatus(): Promise<InstanceStatus> {
  const [counts] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ users: number; admins: number }>`
        SELECT count(*)::int AS users,
          (count(*) FILTER (WHERE role = 'admin'))::int AS admins
        FROM "user"`,
    ),
  );

  return { hasUsers: counts.users > 0, hasAdmin: counts.admins > 0 };
}

export default getInstanceStatus;
