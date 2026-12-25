import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { now } from "../../../kaneo/src/rows";
import { runSql } from "../database/effect-sql";

// The columns of each table under the API's names, in its key order. Constants,
// so `sql.literal` may take them: nothing of a request is in them.
type TableRow = {
  id: string;
  organizationId: string;
  name: string;
  icon: string | null;
  orgPrivilege: string | null;
  createdAt: Date;
  updatedAt: Date;
};
const TABLE = `id, organization_id AS "organizationId", name, icon,
  org_privilege AS "orgPrivilege", created_at AS "createdAt",
  updated_at AS "updatedAt"`;
type FieldRow = {
  id: string;
  tableId: string;
  name: string;
  position: number;
  type: string;
  createdAt: Date;
  updatedAt: Date;
};
const FIELD = `id, table_id AS "tableId", name, position, type,
  created_at AS "createdAt", updated_at AS "updatedAt"`;
type LineRow = {
  id: string;
  tableId: string;
  position: number;
  createdAt: Date;
  updatedAt: Date;
};
const LINE = `id, table_id AS "tableId", position, created_at AS "createdAt",
  updated_at AS "updatedAt"`;
type CellRow = { rowId: string; fieldId: string; value: string | null };

const notFound = (resource: string): never => {
  throw new HTTPException(404, { message: `${resource} not found` });
};

export function attachCellsToRows<
  TRow extends { id: string },
  TCell extends { rowId: string },
>(rows: ReadonlyArray<TRow>, cells: ReadonlyArray<TCell>) {
  const cellsByRow = new Map<string, TCell[]>();
  for (const cell of cells) {
    const rowCells = cellsByRow.get(cell.rowId) ?? [];
    rowCells.push(cell);
    cellsByRow.set(cell.rowId, rowCells);
  }

  return rows.map((row) => ({
    ...row,
    cells: cellsByRow.get(row.id) ?? [],
  }));
}

async function requireTable(organizationId: string, tableId: string) {
  const [table] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TableRow>`SELECT ${sql.literal(TABLE)} FROM data_table
        WHERE id = ${tableId} AND organization_id = ${organizationId} LIMIT 1`,
    ),
  );
  return table ?? notFound("Data table");
}

export async function listDataTables(organizationId: string) {
  return runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TableRow>`SELECT ${sql.literal(TABLE)} FROM data_table
        WHERE organization_id = ${organizationId} ORDER BY name`,
    ),
  );
}

export async function createDataTable(
  organizationId: string,
  values: { name: string; icon?: string | null },
) {
  const [created] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TableRow>`INSERT INTO data_table
        (id, organization_id, name, icon)
        VALUES (${createId()}, ${organizationId}, ${values.name},
          ${values.icon ?? null})
        RETURNING ${sql.literal(TABLE)}`,
    ),
  );
  return created ?? notFound("Created data table");
}

export async function getDataTable(organizationId: string, tableId: string) {
  const table = await requireTable(organizationId, tableId);
  const [fields, rows, cells] = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      Effect.all(
        [
          sql<FieldRow>`SELECT ${sql.literal(FIELD)} FROM data_table_field
            WHERE table_id = ${tableId} ORDER BY position`,
          sql<LineRow>`SELECT ${sql.literal(LINE)} FROM data_table_row
            WHERE table_id = ${tableId} ORDER BY position`,
          sql<CellRow>`SELECT cell.row_id AS "rowId", cell.field_id AS "fieldId",
              cell.value
            FROM data_table_cell cell
              JOIN data_table_row line ON cell.row_id = line.id
            WHERE line.table_id = ${tableId}`,
        ],
        { concurrency: "unbounded" },
      ),
    ),
  );
  return {
    ...table,
    fields,
    rows: attachCellsToRows(rows, cells),
  };
}

export async function updateDataTable(
  organizationId: string,
  tableId: string,
  values: { name?: string; icon?: string | null },
) {
  const [updated] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TableRow>`UPDATE data_table SET ${sql.update({
        ...(values.name !== undefined && { name: values.name }),
        ...(values.icon !== undefined && { icon: values.icon }),
        updated_at: now(),
      })} WHERE id = ${tableId} AND organization_id = ${organizationId}
        RETURNING ${sql.literal(TABLE)}`,
    ),
  );
  return updated ?? notFound("Data table");
}

export async function deleteDataTable(organizationId: string, tableId: string) {
  const [deleted] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TableRow>`DELETE FROM data_table
        WHERE id = ${tableId} AND organization_id = ${organizationId}
        RETURNING ${sql.literal(TABLE)}`,
    ),
  );
  return deleted ?? notFound("Data table");
}

export async function addTextField(
  organizationId: string,
  tableId: string,
  values: { name: string; position?: number },
) {
  await requireTable(organizationId, tableId);
  let position = values.position;
  if (position === undefined) {
    const [result] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{ position: number | null }>`
          SELECT max(position) AS position FROM data_table_field
          WHERE table_id = ${tableId}`,
      ),
    );
    position = (result?.position ?? -1) + 1;
  }
  // `int4` refuses a fraction, here and below; a bare number would be rounded.
  const [created] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<FieldRow>`INSERT INTO data_table_field
        (id, table_id, name, position, type)
        VALUES (${createId()}, ${tableId}, ${values.name},
          ${PgTypes.int4(position)}, 'text')
        RETURNING ${sql.literal(FIELD)}`,
    ),
  );
  return created ?? notFound("Created data table field");
}

export async function updateTextField(
  organizationId: string,
  tableId: string,
  fieldId: string,
  values: { name?: string; position?: number },
) {
  await requireTable(organizationId, tableId);
  const changes = {
    ...(values.name !== undefined && { name: values.name }),
    ...(values.position !== undefined && {
      position: PgTypes.int4(values.position),
    }),
  };
  // The route answers 500 to an empty change.
  if (Object.keys(changes).length === 0) throw new Error("No values to set");

  const [updated] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<FieldRow>`UPDATE data_table_field
        SET ${sql.update({ ...changes, updated_at: now() })}
        WHERE id = ${fieldId} AND table_id = ${tableId} AND type = 'text'
        RETURNING ${sql.literal(FIELD)}`,
    ),
  );
  return updated ?? notFound("Data table field");
}

export async function deleteTextField(
  organizationId: string,
  tableId: string,
  fieldId: string,
) {
  await requireTable(organizationId, tableId);
  const [deleted] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<FieldRow>`DELETE FROM data_table_field
        WHERE id = ${fieldId} AND table_id = ${tableId} AND type = 'text'
        RETURNING ${sql.literal(FIELD)}`,
    ),
  );
  return deleted ?? notFound("Data table field");
}

export async function addRow(
  organizationId: string,
  tableId: string,
  requestedPosition?: number,
) {
  await requireTable(organizationId, tableId);
  let position = requestedPosition;
  if (position === undefined) {
    const [result] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{ position: number | null }>`
          SELECT max(position) AS position FROM data_table_row
          WHERE table_id = ${tableId}`,
      ),
    );
    position = (result?.position ?? -1) + 1;
  }
  const [created] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<LineRow>`INSERT INTO data_table_row (id, table_id, position)
        VALUES (${createId()}, ${tableId}, ${PgTypes.int4(position)})
        RETURNING ${sql.literal(LINE)}`,
    ),
  );
  return created ?? notFound("Created data table row");
}

export async function deleteRow(
  organizationId: string,
  tableId: string,
  rowId: string,
) {
  await requireTable(organizationId, tableId);
  const [deleted] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<LineRow>`DELETE FROM data_table_row
        WHERE id = ${rowId} AND table_id = ${tableId}
        RETURNING ${sql.literal(LINE)}`,
    ),
  );
  return deleted ?? notFound("Data table row");
}

export async function updateCell(
  organizationId: string,
  tableId: string,
  rowId: string,
  fieldId: string,
  value: string | null,
) {
  await requireTable(organizationId, tableId);
  const [[row], [field]] = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      Effect.all(
        [
          sql`SELECT id FROM data_table_row
            WHERE id = ${rowId} AND table_id = ${tableId} LIMIT 1`,
          sql`SELECT id FROM data_table_field
            WHERE id = ${fieldId} AND table_id = ${tableId} AND type = 'text'
            LIMIT 1`,
        ],
        { concurrency: "unbounded" },
      ),
    ),
  );
  if (!row) notFound("Data table row");
  if (!field) notFound("Data table field");

  const [cell] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<CellRow & { createdAt: Date; updatedAt: Date }>`
        INSERT INTO data_table_cell (row_id, field_id, value)
        VALUES (${rowId}, ${fieldId}, ${value})
        ON CONFLICT (row_id, field_id)
          DO UPDATE SET value = EXCLUDED.value, updated_at = ${now()}
        RETURNING row_id AS "rowId", field_id AS "fieldId", value,
          created_at AS "createdAt", updated_at AS "updatedAt"`,
    ),
  );
  return cell ?? notFound("Updated data table cell");
}
