import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import { ACTIVITY, type ActivityRow } from "../rows";

async function getActivitiesFromTaskId(taskId: string) {
  /*
    Content is returned exactly as stored. A previous upstream fix for
    "Check list won't save" (#640) collapsed every newline run here
    (replace(/\n+/g, "\n")), which silently destroyed blank lines between
    paragraphs on every read — the client never received them, so no amount
    of editor-side normalization could bring them back (KFL-330).
  */
  return runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<ActivityRow>`SELECT ${sql.literal(ACTIVITY)}
        FROM activity WHERE task_id = ${taskId}
        ORDER BY created_at DESC`,
    ),
  );
}

export default getActivitiesFromTaskId;
