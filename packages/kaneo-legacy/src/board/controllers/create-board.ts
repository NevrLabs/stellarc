import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { BOARD, type BoardRow } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";

export const DEFAULT_PROJECT_COLUMNS = [
  { name: "To Do", slug: "to-do", position: 0, isFinal: false },
  { name: "In Progress", slug: "in-progress", position: 1, isFinal: false },
  { name: "In Review", slug: "in-review", position: 2, isFinal: false },
  { name: "Done", slug: "done", position: 3, isFinal: true },
] as const;

async function createBoard(
  organizationId: string,
  name: string,
  icon: string,
  slug: string,
) {
  /*
    No `position` here on purpose. Upstream's reordering commit (207504dc)
    added `position: maxPosition === null ? 0 : maxPosition + 1` plus a `max`
    import, but never the query defining `maxPosition` — so every board
    insert threw "maxPosition is not defined".

    The rest of that feature never landed in this fork: the board table has no
    `position` column, no migration adds one, and there is no board
    reorder endpoint. Sidebar order is reconciled client-side in
    reconcileSidebarOrder instead. Writing a column that does not exist would
    just move the 500 from JS to SQL.
  */
  return runSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const [createdBoard] = yield* sql<BoardRow>`INSERT INTO board
            (id, organization_id, name, icon, slug)
            VALUES (${createId()}, ${organizationId}, ${name}, ${icon}, ${slug})
            RETURNING ${sql.literal(BOARD)}`;

          for (const col of DEFAULT_PROJECT_COLUMNS) {
            yield* sql`INSERT INTO "column"
              (id, board_id, name, slug, position, is_final)
              VALUES (${createId()}, ${createdBoard.id}, ${col.name},
                ${col.slug}, ${col.position}, ${col.isFinal})`;
          }

          return createdBoard;
        }),
      );
    }),
  );
}

export default createBoard;
