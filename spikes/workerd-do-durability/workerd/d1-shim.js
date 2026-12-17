// BYOC D1 binding: the workerd-side implementation of `env.DB`.
// config.capnp wraps this service with workerd's built-in `cloudflare-internal:d1-api`
// module (the same JS that implements D1 on Cloudflare), so app code sees a real
// D1Database. That module speaks D1's HTTP protocol to its `fetcher`; this worker
// answers it from DO SQLite — the miniflare pattern, minus miniflare.
import { DurableObject } from "cloudflare:workers";

export class D1Db extends DurableObject {
  async fetch(req) {
    const url = new URL(req.url);
    const format = url.searchParams.get("resultsFormat") ?? "ARRAY_OF_OBJECTS";
    const body = await req.json();
    const stmts = Array.isArray(body) ? body : [body];
    const sql = this.ctx.storage.sql;
    let out;
    try {
      // A batch is atomic on D1; mirror that with one SQLite transaction.
      out = this.ctx.storage.transactionSync(() => stmts.map((s) => run(sql, s, format)));
    } catch (e) {
      out = stmts.map(() => ({ success: false, error: String(e?.message ?? e) }));
    }
    await this.ctx.storage.sync();
    return Response.json(Array.isArray(body) ? out : out[0]);
  }
}

function run(sql, { sql: text, params = [] }, format) {
  const t0 = performance.now();
  const before = sql.databaseSize;
  const cur = sql.exec(text, ...params.map(fromWire));
  const rows = cur.raw().toArray();
  const columns = cur.columnNames;
  const changes = cur.rowsWritten;
  const lastRowId = changes ? sql.exec("SELECT last_insert_rowid() AS id").one().id : 0;
  const meta = {
    duration: performance.now() - t0,
    changes,
    last_row_id: lastRowId,
    changed_db: changes > 0,
    size_after: sql.databaseSize,
    size_before: before,
    rows_read: cur.rowsRead,
    rows_written: cur.rowsWritten,
  };
  const results =
    format === "NONE" ? undefined
    : format === "ROWS_AND_COLUMNS" ? { columns, rows }
    : rows.map((r) => Object.fromEntries(r.map((v, i) => [columns[i], v])));
  return { success: true, meta, ...(results === undefined ? {} : { results }) };
}

// D1 accepts booleans and treats them as 0/1; DO SQLite rejects them.
const fromWire = (v) => (typeof v === "boolean" ? Number(v) : v);

export default {
  fetch(req, env) {
    return env.D1DB.get(env.D1DB.idFromName("db")).fetch(req);
  },
};
