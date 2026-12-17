// One source, two runtimes: Cloudflare (wrangler.jsonc) and workerd (config.capnp).
// Bindings come only from `env`; there is no deploy-mode branching anywhere.
import { DurableObject } from "cloudflare:workers";

const PAYLOAD_BYTES = 1024;

// Deterministic ~1 KiB payload for a seq, plus its sha256 — the driver recomputes
// both, so a torn/partial row shows up as a checksum mismatch.
async function payloadFor(seq) {
  const head = `seq=${seq};`;
  const payload = head + "x".repeat(PAYLOAD_BYTES - head.length);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
  const sha = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { payload, sha };
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function readSeq(req) {
  const { seq } = await req.json();
  if (!Number.isSafeInteger(seq) || seq < 0) throw new Error("seq must be a non-negative integer");
  return seq;
}

export class Log extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS writes (
      seq INTEGER PRIMARY KEY, payload TEXT NOT NULL, sha TEXT NOT NULL, at INTEGER NOT NULL)`);
    // Second table touched in the same transaction as `writes`: count must always equal
    // COUNT(*) FROM writes, or a multi-statement transaction was torn.
    sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL)`);
    sql.exec(`INSERT OR IGNORE INTO meta (k, v) VALUES ('count', 0)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS ticks (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL)`);
  }

  async fetch(req) {
    const { pathname } = new URL(req.url);
    const sql = this.ctx.storage.sql;

    if (req.method === "POST" && pathname === "/write") {
      const seq = await readSeq(req);
      const { payload, sha } = await payloadFor(seq);
      this.ctx.storage.transactionSync(() => {
        const inserted = sql.exec(
          "INSERT INTO writes (seq, payload, sha, at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING seq",
          seq, payload, sha, Date.now(),
        ).toArray().length;
        if (inserted) sql.exec("UPDATE meta SET v = v + 1 WHERE k = 'count'");
      });
      // Explicit flush: resolves only once the transaction is durably committed by the
      // runtime. The output gate would hold the response anyway; this makes it explicit.
      await this.ctx.storage.sync();
      return json({ ok: true, seq });
    }

    if (req.method === "POST" && pathname === "/alarm/start") {
      const ms = Number(this.env.ALARM_MS);
      if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + ms);
      return json({ ok: true, alarm_ms: ms });
    }

    if (req.method === "GET" && pathname === "/dump") {
      const rows = sql.exec("SELECT seq, sha, length(payload) AS len, payload FROM writes ORDER BY seq").toArray();
      const count = sql.exec("SELECT v FROM meta WHERE k = 'count'").one().v;
      const ticks = sql.exec("SELECT COUNT(*) AS n, MAX(at) AS last FROM ticks").one();
      let integrity;
      try {
        integrity = sql.exec("PRAGMA quick_check").toArray().map((r) => Object.values(r)[0]).join(",");
      } catch (e) {
        integrity = `unavailable: ${e.message}`;
      }
      return json({ rows, count, ticks, alarm: await this.ctx.storage.getAlarm(), integrity, db_bytes: sql.databaseSize });
    }

    return json({ error: "not found" }, 404);
  }

  async alarm() {
    // Re-arm first: if the process dies mid-handler the runtime retries this alarm anyway.
    await this.ctx.storage.setAlarm(Date.now() + Number(this.env.ALARM_MS));
    this.ctx.storage.sql.exec("INSERT INTO ticks (at) VALUES (?)", Date.now());
  }
}

let d1Ready;
const d1Schema = (db) =>
  (d1Ready ??= db
    .prepare("CREATE TABLE IF NOT EXISTS d1_writes (seq INTEGER PRIMARY KEY, payload TEXT NOT NULL, sha TEXT NOT NULL)")
    .run()
    .catch((e) => { d1Ready = undefined; throw e; }));

export default {
  async fetch(req, env) {
    const { pathname } = new URL(req.url);
    try {
      if (pathname === "/health") return json({ ok: true });

      // D1-shaped endpoint: identical code on Cloudflare D1 and on the workerd DO-backed shim.
      if (req.method === "POST" && pathname === "/d1/write") {
        const seq = await readSeq(req);
        const { payload, sha } = await payloadFor(seq);
        await d1Schema(env.DB);
        const res = await env.DB.prepare("INSERT OR IGNORE INTO d1_writes (seq, payload, sha) VALUES (?1, ?2, ?3)")
          .bind(seq, payload, sha)
          .run();
        return json({ ok: res.success, seq, meta: { changes: res.meta.changes, last_row_id: res.meta.last_row_id } });
      }
      if (req.method === "GET" && pathname === "/d1/dump") {
        await d1Schema(env.DB);
        const { results, success } = await env.DB
          .prepare("SELECT seq, sha, length(payload) AS len, payload FROM d1_writes ORDER BY seq")
          .all();
        const first = await env.DB.prepare("SELECT COUNT(*) AS n FROM d1_writes").first("n");
        return json({ success, rows: results, count: first });
      }

      const stub = env.LOG.get(env.LOG.idFromName("spike"));
      return await stub.fetch(req);
    } catch (e) {
      return json({ error: String(e?.message ?? e) }, 500);
    }
  },
};
