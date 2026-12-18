// ONE source for wrangler dev and open-source workerd (workerd runs wrangler's bundle of it).
//   /do/*  -> per-org Durable Object: Better Auth + CRUD on DO SQLite (drizzle durable-sqlite)
//   /pg/*  -> stateless Worker: Better Auth + CRUD on Postgres (drizzle postgres-js, direct URL;
//             on Cloudflare this URL would come from a Hyperdrive binding)
//   /cel   -> CEL rule evaluation + cost-bound rejection
import { DurableObject } from "cloudflare:workers";
import { drizzle as drizzleDo } from "drizzle-orm/durable-sqlite";
import { drizzle as drizzlePg } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { sqliteKit, pgKit, defineItem, ddl } from "./schema.js";
import { makeAuth, authSchema } from "./auth.js";
import { crud } from "./crud.js";
import { celReport } from "./cel.js";

const tables = (kit) => {
  const auth = authSchema(kit);
  return { item: defineItem(kit), auth, all: [defineItem(kit), ...Object.values(auth)] };
};
const SQLITE = tables(sqliteKit);
const PG = tables(pgKit);
const json = (v, status = 200) => Response.json(v, { status });

export class OrgDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.auths = new Map();
    for (const t of SQLITE.all) ctx.storage.sql.exec(ddl(sqliteKit, t));
    this.db = drizzleDo(ctx.storage);
  }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/do/crud") return json(await crud(this.db, SQLITE.item, "sqlite"));
    if (url.pathname.startsWith("/do/api/auth")) {
      let auth = this.auths.get(url.origin);
      if (!auth) this.auths.set(url.origin, (auth = makeAuth({
        db: this.db, kit: sqliteKit, schema: SQLITE.auth, basePath: "/do/api/auth", baseURL: url.origin, secret: this.env.BETTER_AUTH_SECRET,
      })));
      return auth.handler(req);
    }
    return json({ error: "not found" }, 404);
  }
}

async function withPg(env, ctx, fn) {
  // I/O objects cannot outlive a request in Workers: one short-lived client per request.
  const client = postgres(env.PG_URL, { max: 1, fetch_types: false });
  try { return await fn(client, drizzlePg(client)); } finally { ctx.waitUntil(client.end({ timeout: 1 })); }
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p === "/health") return new Response("ok");
    if (p === "/cel") return json(celReport({ only: url.searchParams.get("only"), unguardedN: Number(url.searchParams.get("unguarded") ?? 0) }));
    if (p === "/schema") return json({ sqlite: SQLITE.all.map((t) => ddl(sqliteKit, t)), pg: PG.all.map((t) => ddl(pgKit, t)) });
    if (p.startsWith("/do/")) return env.ORG.get(env.ORG.idFromName("o1")).fetch(req);
    if (p === "/pg/setup") return withPg(env, ctx, async (sql) => {
      const stmts = PG.all.map((t) => ddl(pgKit, t));
      for (const t of PG.all) await sql.unsafe(`DROP TABLE IF EXISTS "${pgKit.tableConfig(t).name}"`);
      for (const s of stmts) await sql.unsafe(s);
      return json({ created: stmts.length });
    });
    if (p === "/pg/crud") return withPg(env, ctx, async (_, db) => json(await crud(db, PG.item, "pg")));
    if (p.startsWith("/pg/api/auth")) return withPg(env, ctx, (_, db) =>
      makeAuth({ db, kit: pgKit, schema: PG.auth, basePath: "/pg/api/auth", baseURL: url.origin, secret: env.BETTER_AUTH_SECRET }).handler(req));
    return json({ error: "not found" }, 404);
  },
};
