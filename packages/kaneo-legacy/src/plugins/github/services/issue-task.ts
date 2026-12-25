import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../../database/effect-sql";
import { claimNumbers } from "../../../task/controllers/claim-task-numbers";
import { type CreateExternalLinkParams, linkOnce } from "./link-manager";

/**
 * Makes the task of an issue, with its link: both or neither, and one for each
 * issue, also when it is asked for twice at the same moment. Nothing is
 * returned when the issue has its task already.
 */
export async function createTaskOfIssue({
  boardId,
  title,
  description,
  status,
  inColumn,
  priority,
  link,
}: {
  boardId: string;
  title: string;
  description: string;
  status: string;
  /** Whether it goes into the column of its status. */
  inColumn: boolean;
  priority: string | null;
  link: Omit<CreateExternalLinkParams, "taskId">;
}): Promise<{ id: string; number: number } | undefined> {
  const id = createId();
  return runSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return yield* linkOnce(
        { ...link, taskId: id },
        Effect.gen(function* () {
          const number = yield* claimNumbers(boardId, 1);
          const column = inColumn
            ? sql`(SELECT id FROM "column" WHERE board_id = ${boardId}
                AND slug = ${status} LIMIT 1)`
            : sql`NULL`;
          yield* sql`INSERT INTO task (id, board_id, title, description, status,
              column_id, priority, number)
            VALUES (${id}, ${boardId}, ${title}, ${description}, ${status},
              ${column}, ${priority}, ${number})`;
          return { id, number };
        }),
      );
    }),
  );
}
