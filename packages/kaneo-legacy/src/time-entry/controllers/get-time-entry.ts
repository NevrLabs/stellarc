import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import { TIME_ENTRY, type TimeEntryRow } from "../rows";

async function getTimeEntry(id: string) {
  const [timeEntry] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TimeEntryRow>`SELECT ${sql.literal(TIME_ENTRY)}
        FROM time_entry WHERE id = ${id}`,
    ),
  );

  return timeEntry;
}

export default getTimeEntry;
