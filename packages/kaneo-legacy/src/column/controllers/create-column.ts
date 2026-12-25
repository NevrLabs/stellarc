import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { COLUMN, type ColumnRow } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { VIRTUAL_STATUSES } from "../../task/validate-task-fields";

export function toSlug(name: string): string {
  const slug = name
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");

  return /[\p{L}\p{N}]/u.test(slug) ? slug : "";
}

async function createColumn({
  boardId,
  name,
  icon,
  color,
  isFinal,
}: {
  boardId: string;
  name: string;
  icon?: string;
  color?: string;
  isFinal?: boolean;
}) {
  const slug = toSlug(name);

  if (!slug) {
    throw new HTTPException(400, {
      message: "Column name must contain at least one alphanumeric character",
    });
  }

  if ((VIRTUAL_STATUSES as readonly string[]).includes(slug)) {
    throw new HTTPException(409, {
      message: `Column slug "${slug}" is reserved for virtual task statuses`,
    });
  }

  const existing = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM "column"
        WHERE board_id = ${boardId} AND slug = ${slug}`,
    ),
  );

  if (existing.length > 0) {
    throw new HTTPException(409, {
      message: `Column with slug "${slug}" already exists in this board`,
    });
  }

  const [{ maxPosition }] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ maxPosition: number }>`
        SELECT COALESCE(MAX(position), -1) AS "maxPosition" FROM "column"
        WHERE board_id = ${boardId}`,
    ),
  );

  const [created] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<ColumnRow>`INSERT INTO "column"
        (id, board_id, name, slug, position, icon, color, is_final)
        VALUES (${createId()}, ${boardId}, ${name}, ${slug},
          ${maxPosition + 1}, ${icon || null}, ${color || null},
          ${isFinal ?? false})
        RETURNING ${sql.literal(COLUMN)}`,
    ),
  );

  if (!created) {
    throw new HTTPException(500, { message: "Failed to create column" });
  }

  return created;
}

export default createColumn;
