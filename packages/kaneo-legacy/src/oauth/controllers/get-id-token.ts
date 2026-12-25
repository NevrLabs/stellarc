import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";

async function getIdToken(userId: string) {
  const [account] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ idToken: string | null }>`SELECT id_token AS "idToken"
        FROM account WHERE user_id = ${userId} AND provider_id = 'custom'
        ORDER BY updated_at DESC
        LIMIT 1`,
    ),
  );

  return { idToken: account?.idToken ?? null };
}

export default getIdToken;
