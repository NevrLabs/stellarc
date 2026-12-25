import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { LABEL, type LabelRow } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";

async function getLabelsByTaskId(taskId: string) {
  return runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<LabelRow>`SELECT ${sql.literal(LABEL)} FROM label
        WHERE task_id = ${taskId}`,
    ),
  );
}

export default getLabelsByTaskId;
