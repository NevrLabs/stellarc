import { describe, expect, test } from "bun:test"
import { Data, Effect, Layer } from "effect"
import { HttpRouter, HttpServerResponse as HttpResponse } from "effect/http"
import { EventStore, EventStoreMemory, makeMemoryStore } from "./events.ts"
import { compose, type Plugin } from "./kernel.ts"

// One runnable check per kernel decision (D3/D4/D7/D10/D12/D13).

interface ServeOpts {
  granted?: ReadonlySet<string>
  store?: Layer.Layer<EventStore, unknown>
  principals?: ReadonlyMap<string, string>
}

const serve = (plugins: readonly Plugin[], opts: ServeOpts = {}) => {
  const store = opts.store ?? EventStoreMemory
  return HttpRouter.toWebHandler(
    compose(plugins, {
      granted: opts.granted ?? new Set(),
      store,
      principals: opts.principals ?? new Map(),
    }).pipe(Layer.provide(store)),
  ).handler
}

const call = (
  handler: (req: any, context?: any) => Promise<Response>,
  path: string,
  init?: RequestInit,
) => handler(new Request(`http://test${path}`, init))

describe("boot composition (was D7)", () => {
  const ok: Plugin = {
    manifest: { id: "t1", version: "1", events: [], capabilities: [], routes: [] },
    setup: () => {},
  }

  test("a bad manifest kills the boot", () => {
    expect(() =>
      compose([{ ...ok, manifest: { ...ok.manifest, id: "BAD_ID" } }], {
        granted: new Set(),
        store: EventStoreMemory,
        principals: new Map(),
      }),
    ).toThrow(/lowercase kebab/)
  })

  test("an undeclared route registration kills the boot", () => {
    expect(() =>
      compose([{
        ...ok,
        setup: (ctx) =>
          ctx.route({ method: "GET", path: "/x" }, () => HttpResponse.json({})),
      }], { granted: new Set(), store: EventStoreMemory, principals: new Map() }),
    ).toThrow(/not declared/)
  })
})

describe("credential gate (was D12/D3/D4)", () => {
  const ping: Plugin = {
    manifest: {
      id: "t1",
      version: "1",
      events: ["ticked"],
      capabilities: ["t1:ping"],
      routes: [{ method: "POST", path: "/t1/ping", capability: "t1:ping" }],
    },
    setup: (ctx) =>
      ctx.route({ method: "POST", path: "/t1/ping" }, (_req, auth) =>
        Effect.gen(function* () {
          const stored = yield* auth.append("ticked", { schemaVersion: 1, payload: null })
          return yield* HttpResponse.json({ actor: stored.actor }, { status: 201 })
        })),
  }
  const PRINCIPALS = new Map([["secret-token", "agent:orion"]])
  const post = (h: any, token?: string) =>
    call(h, "/t1/ping", {
      method: "POST",
      headers: token ? { authorization: `Bearer ${token}` } : {},
    })

  test("no credential on a mutation route → 401 before gate or handler (was D12)", async () => {
    const res = await post(serve([ping], { granted: new Set(["t1:ping"]) }))
    expect(res.status).toBe(401)
  })

  test("unknown token → 401", async () => {
    const res = await post(serve([ping], { granted: new Set(["t1:ping"]) }), "wrong")
    expect(res.status).toBe(401)
  })

  test("granted (declared ∩ allowlist) → handler runs; actor comes from the credential", async () => {
    const res = await post(
      serve([ping], { granted: new Set(["t1:ping"]), principals: PRINCIPALS }),
      "secret-token",
    )
    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ actor: "agent:orion" })
  })

  test("authenticated but not granted → 403 (fail closed)", async () => {
    const res = await post(serve([ping], { principals: PRINCIPALS }), "secret-token")
    expect(res.status).toBe(403)
  })

  test("model:call is never grantable (was D4)", () => {
    const bad: Plugin = {
      manifest: { id: "t2", version: "1", events: [], capabilities: ["model:call"], routes: [] },
      setup: () => {},
    }
    expect(() =>
      compose([bad], {
        granted: new Set(["model:call"]),
        store: EventStoreMemory,
        principals: new Map(),
      }),
    ).toThrow(/never grantable/)
  })
})

describe("event provenance (was D10)", () => {
  test("auth.append prefixes the plugin id and stamps the credential's actor", async () => {
    const store = makeMemoryStore()
    const emitter: Plugin = {
      manifest: {
        id: "t1",
        version: "1",
        events: ["ticked"],
        capabilities: [],
        routes: [{ method: "POST", path: "/t1/emit" }],
      },
      setup: (ctx) =>
        ctx.route({ method: "POST", path: "/t1/emit" }, (_req, auth) =>
          auth.append("ticked", { schemaVersion: 1, payload: null }).pipe(
            Effect.flatMap(() => HttpResponse.json({ ok: true })),
          )),
    }
    const h = serve([emitter], {
      store: Layer.succeed(EventStore, store),
      principals: new Map([["t", "human:dev"]]),
    })
    const res = await call(h, "/t1/emit", {
      method: "POST",
      headers: { authorization: "Bearer t" },
    })
    expect(res.status).toBe(200) // fixture returns plain ok — provenance is the assertion
    const events = await Effect.runPromise(store.read(10))
    expect(events[0]).toMatchObject({ type: "t1:ticked", actor: "human:dev" })
  })

  test("auth.append refuses undeclared event names (kernel-wrapped → 500, nothing stored)", async () => {
    const store = makeMemoryStore()
    const emitter: Plugin = {
      manifest: {
        id: "t1",
        version: "1",
        events: ["ticked"],
        capabilities: [],
        routes: [{ method: "POST", path: "/t1/emit" }],
      },
      setup: (ctx) =>
        ctx.route({ method: "POST", path: "/t1/emit" }, (_req, auth) =>
          auth.append("undeclared", { schemaVersion: 1, payload: null }).pipe(
            Effect.flatMap(() => HttpResponse.json({ ok: true })),
          )),
    }
    const h = serve([emitter], {
      store: Layer.succeed(EventStore, store),
      principals: new Map([["t", "human:dev"]]),
    })
    const res = await call(h, "/t1/emit", {
      method: "POST",
      headers: { authorization: "Bearer t" },
    })
    expect(res.status).toBe(500)
    const events = await Effect.runPromise(store.read(10))
    expect(events).toEqual([]) // nothing was appended
  })
})

describe("quarantine (was D13)", () => {
  const flaky: Plugin = {
    manifest: {
      id: "t1",
      version: "1",
      events: ["ticked"],
      capabilities: [],
      routes: [{ method: "GET", path: "/t1/flaky" }],
    },
    setup: (ctx) =>
      ctx.route({ method: "GET", path: "/t1/flaky" }, () => Effect.fail(new Flaky({}))),
  }

  test("3 failures fail-closed the plugin; later calls are 503 without dispatch", async () => {
    const store = makeMemoryStore()
    const h = serve([flaky], { store: Layer.succeed(EventStore, store) })
    for (const expected of [500, 500, 503, 503]) {
      const res = await call(h, "/t1/flaky")
      expect(res.status).toBe(expected)
    }

    const events = await Effect.runPromise(store.read(10))
    expect(events[0].type).toBe("kernel:plugin.quarantined")
    expect(events[0].actor).toBe("system:kernel")
    expect(events[0].payload).toMatchObject({ plugin: "t1" })
  })
})

class Flaky extends Data.TaggedError("Flaky")<Record<string, never>> {}
