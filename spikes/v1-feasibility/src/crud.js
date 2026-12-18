// The SAME CRUD + CAS script runs against DO SQLite and Postgres through drizzle's
// query builder. Every step returns plain JSON so the driver can diff the two runs.
import { and, count, eq, like, sql } from "drizzle-orm";

export async function crud(db, item, dialect) {
  const out = {};
  const step = async (name, fn) => {
    try { out[name] = await fn(); } catch (e) { out[name] = { error: String(e?.message ?? e).slice(0, 300) }; }
  };
  const cas = (expect, version, body, at) =>
    db.update(item).set({ version, body, updatedAt: at })
      .where(and(eq(item.id, "i1"), eq(item.version, expect)))
      .returning({ id: item.id, version: item.version });

  await step("reset", async () => (await db.delete(item).returning({ id: item.id })).length >= 0);
  await step("insert", () => db.insert(item).values([
    { id: "i1", body: { a: 1, tags: ["x"], nested: { ok: true } }, version: 1, updatedAt: 1700000000000 },
    { id: "i2", body: { a: 2, tags: [] }, version: 1, updatedAt: 1700000000001 },
  ]).returning());
  await step("select", () => db.select().from(item).where(eq(item.id, "i1")));
  await step("cas_ok", () => cas(1, 2, { a: 10, tags: ["x", "y"] }, 1700000000100));
  await step("cas_stale", () => cas(1, 3, { a: 99 }, 1700000000200)); // must touch 0 rows
  await step("upsert", () => db.insert(item).values({ id: "i2", body: { a: 20 }, version: 1, updatedAt: 1700000000300 })
    .onConflictDoUpdate({ target: item.id, set: { version: sql`${item.version} + 1`, body: { a: 20 } } }).returning());
  await step("list", () => db.select().from(item).orderBy(item.id));
  await step("count", async () => (await db.select({ n: count() }).from(item))[0].n);
  await step("big_epoch_ms", async () => {
    await db.update(item).set({ updatedAt: 8640000000000000 }).where(eq(item.id, "i2")); // max JS Date ms
    return (await db.select({ at: item.updatedAt }).from(item).where(eq(item.id, "i2")))[0].at;
  });
  await step("delete", () => db.delete(item).where(eq(item.id, "i2")).returning({ id: item.id }));
  await step("tx_rollback", async () => {
    try {
      await db.transaction(async (tx) => {
        await tx.update(item).set({ version: 99 }).where(eq(item.id, "i1"));
        throw new Error("rollback-please");
      });
    } catch (e) { if (!String(e?.message).includes("rollback-please")) throw e; }
    return (await db.select({ v: item.version }).from(item).where(eq(item.id, "i1")))[0];
  });

  // Non-portable probes: expected to differ by dialect; reported, not diffed.
  const raw = (q) => (dialect === "sqlite" ? db.all(q) : db.execute(q));
  const probes = {};
  const probe = async (name, q) => {
    try { probes[name] = JSON.parse(JSON.stringify(await raw(q))); } catch (e) { probes[name] = { error: String(e?.message ?? e).slice(0, 200) }; }
  };
  await probe("sqlite_json_extract", sql`select json_extract(body, '$.a') as a from item where id = 'i1'`);
  await probe("pg_jsonb_arrow", sql`select (body::jsonb)->>'a' as a from item where id = 'i1'`);
  await probe("raw_count_type", sql`select count(*) as n from item`);
  // durable-sqlite wraps the callback in storage.transactionSync, so only a SYNC callback
  // (sync .run()) can roll back; postgres-js only offers async. No shared tx pattern.
  if (dialect === "sqlite") {
    try {
      db.transaction((tx) => {
        tx.update(item).set({ version: 98 }).where(eq(item.id, "i1")).run();
        throw new Error("rollback-please");
      });
    } catch (e) { if (!String(e?.message).includes("rollback-please")) probes.tx_rollback_sync = { error: String(e?.message) }; }
    probes.tx_rollback_sync ??= db.select({ v: item.version }).from(item).where(eq(item.id, "i1")).get();
  }
  // Query-builder calls that LOOK portable but are dialect-defined (collation, LIKE case).
  const ids = async (q) => (await q).map((r) => r.id);
  try {
    await db.insert(item).values(["apple", "Banana", "cherry"].map((id) => ({ id, body: {}, version: 1, updatedAt: 0 })));
    probes.order_by_text = await ids(db.select({ id: item.id }).from(item).orderBy(item.id));
    probes.like_upper_pattern = await ids(db.select({ id: item.id }).from(item).where(like(item.id, "APP%")));
  } catch (e) { probes.collation = { error: String(e?.message ?? e).slice(0, 200) }; }
  return { portable: out, probes };
}
