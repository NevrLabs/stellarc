import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { Context } from "hono";
import { runSql } from "../database/effect-sql";
import { decided, RoleRow } from "./decided";

/** Asks the database: the session's user comes from a cookie that remembers
 * the role for minutes after it was taken away. */
export async function isInstanceAdmin(c: Context): Promise<boolean> {
  const userId = c.get("userId");
  if (!userId) return false;

  const [row] = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        RoleRow,
        sql`SELECT role FROM "user" WHERE id = ${userId} LIMIT 1`,
      ),
    ),
  );

  return row?.role === "admin";
}
