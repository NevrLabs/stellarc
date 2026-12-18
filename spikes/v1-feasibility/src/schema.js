// ONE schema source for both dialects. Every table is written once against a tiny column
// kit; each dialect supplies the kit. Storage is kept identical where it matters:
// text ids, integer epoch ms (Dates included), TEXT JSON, integer CAS version.
import { sqliteTable, integer, text as sqliteText, getTableConfig as sqliteConfig } from "drizzle-orm/sqlite-core";
import { pgTable, integer as pgInt, bigint, boolean, text as pgText, customType, getTableConfig as pgConfig } from "drizzle-orm/pg-core";
import { getAuthTables } from "better-auth/db";

const pgEpochDate = customType({
  dataType: () => "bigint",
  toDriver: (d) => d.getTime(),
  fromDriver: (v) => new Date(Number(v)),
});
const pgJsonText = customType({
  dataType: () => "text",
  toDriver: (v) => JSON.stringify(v),
  fromDriver: (v) => JSON.parse(v),
});

export const sqliteKit = {
  dialect: "sqlite",
  table: sqliteTable,
  tableConfig: sqliteConfig,
  text: (n) => sqliteText(n),
  int: (n) => integer(n),
  ms: (n) => integer(n), // epoch ms as a JS number
  bool: (n) => integer(n, { mode: "boolean" }),
  date: (n) => integer(n, { mode: "timestamp_ms" }), // JS Date <-> epoch ms
  json: (n) => sqliteText(n, { mode: "json" }),
};

export const pgKit = {
  dialect: "pg",
  table: pgTable,
  tableConfig: pgConfig,
  text: (n) => pgText(n),
  int: (n) => pgInt(n),
  ms: (n) => bigint(n, { mode: "number" }),
  bool: (n) => boolean(n), // the one dialect-native type: same JS value, different storage
  date: (n) => pgEpochDate(n),
  json: (n) => pgJsonText(n),
};

// The portable app table used by the CRUD/CAS parity run.
export const defineItem = (k) =>
  k.table("item", {
    id: k.text("id").primaryKey(),
    body: k.json("body").notNull(),
    version: k.int("version").notNull(),
    updatedAt: k.ms("updated_at").notNull(),
  });

// Better Auth tables (core + every plugin in `options`) generated from Better Auth's own
// metadata through the same kit, so plugin tables never get hand-written per dialect.
const BA_TYPE = { string: "text", boolean: "bool", number: "int", date: "date", json: "json", "string[]": "json", "number[]": "json" };
const snake = (s) => s.replace(/([a-z\d])([A-Z])/g, "$1_$2").toLowerCase();
export function defineAuth(k, options) {
  const out = {};
  for (const [key, t] of Object.entries(getAuthTables(options))) {
    if (t.disableMigrations) continue;
    const cols = { id: k.text("id").primaryKey() };
    for (const [field, a] of Object.entries(t.fields)) {
      const name = a.fieldName || field;
      const kind = a.type === "number" && a.bigint ? "ms" : BA_TYPE[Array.isArray(a.type) ? "string" : a.type];
      if (!kind) throw new Error(`unmapped Better Auth type ${a.type} on ${key}.${field}`);
      let c = k[kind](snake(name));
      if (a.required) c = c.notNull();
      if (a.unique) c = c.unique();
      cols[name] = c;
    }
    out[t.modelName ?? key] = k.table(snake(t.modelName ?? key), cols);
  }
  return out;
}

// Tiny DDL generator (CREATE TABLE only). ponytail: no FKs/indexes/ALTERs — drizzle-kit owns
// real migrations; this exists so the spike needs no codegen step.
export function ddl(k, table) {
  const c = k.tableConfig(table);
  const cols = c.columns.map((col) =>
    [`"${col.name}"`, col.getSQLType(), col.primary && "PRIMARY KEY", col.notNull && !col.primary && "NOT NULL", col.isUnique && "UNIQUE"]
      .filter(Boolean).join(" "));
  return `CREATE TABLE IF NOT EXISTS "${c.name}" (${cols.join(", ")})`;
}
