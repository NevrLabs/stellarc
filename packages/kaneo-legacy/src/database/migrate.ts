import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Pool } from "pg";

type Journal = { entries: Array<{ tag: string; when: number }> };

/**
 * Runs what is missing of the migrations in `folder`, all in one transaction.
 *
 * Drizzle's migrator did this until ADR 0022, and every deployed database has
 * its ledger: the same table, the same hash, and the same rule. A migration is
 * missing when its `when` in the journal is later than that of the last one that
 * ran; neither its name nor its hash is looked at. So a new one needs a later
 * `when` than all others, or databases that are up to date skip it.
 *
 * On a `pg` pool: many files hold several statements between two breakpoints,
 * and Effect's client sends one statement at a time.
 */
export async function migrate(pool: Pool, folder: string): Promise<void> {
  const journal: Journal = JSON.parse(
    await readFile(join(folder, "meta/_journal.json"), "utf8"),
  );
  const migrations = await Promise.all(
    journal.entries.map(async ({ tag, when }) => ({
      when,
      text: await readFile(join(folder, `${tag}.sql`), "utf8"),
    })),
  );

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Two servers may start at once: the second one finds nothing left to do.
    await client.query("SELECT pg_advisory_xact_lock(2026, 80)");
    await client.query("CREATE SCHEMA IF NOT EXISTS drizzle");
    await client.query(`CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (
      id SERIAL PRIMARY KEY,
      hash text NOT NULL,
      created_at bigint
    )`);
    const { rows } = await client.query(
      "SELECT created_at FROM drizzle.__drizzle_migrations ORDER BY created_at DESC LIMIT 1",
    );
    for (const { when, text } of migrations) {
      if (rows[0] && Number(rows[0].created_at) >= when) continue;
      // The text of a file in this repository, which no request can influence.
      for (const statements of text.split("--> statement-breakpoint"))
        await client.query(statements);
      await client.query(
        "INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)",
        [createHash("sha256").update(text).digest("hex"), when],
      );
    }
    await client.query("COMMIT");
    client.release();
  } catch (error) {
    // Closing the connection rolls back too, if it is the one that failed.
    await client.query("ROLLBACK").catch(() => {});
    client.release(true);
    throw error;
  }
}
