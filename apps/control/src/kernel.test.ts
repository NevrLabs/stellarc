import { describe, expect, test } from "bun:test"
import { Data, Effect, Layer } from "effect"
import { HttpRouter, HttpServerResponse as HttpResponse } from "effect/http"
import { EventStore, EventStoreMemory, makeMemoryStore } from "./events.ts"
import { compose, type Plugin, type PluginContext } from "./kernel.ts"

// One runnable check per kernel decision (D3/D4/D7/D10/D13).

const serve = (plugins: readonly Plugin[], granted: ReadonlySet<string> = new Set()) =>
  HttpRouter.toWebHandler(
    compose(plugins, { granted }).pipe(Layer.provide(EventStoreMemory)),
  ).handler

const call = (
  handler: (req: any, context?: any) => Promise<Response>,
  path: string,
) => handler(new Request(`http://test${path}`))

const ctxOf = (plugin: Plugin): PluginContext => {
  let captured!: PluginContext
  compose([{ ...plugin, setup: (ctx) => (captured = ctx, plugin.setup(ctx)) }], {
    store: EventStoreMemory,
    granted: new Set(),
  })
  return captured
}

describe("boot composition (was D7)", () => {
  const ok: Plugin = {
    manifest: { id: "t1", version: "1", events: [], capabilities: [], routes: [] },
    setup: () => {},
  }

  test("a bad manifest kills the boot", () => {
    expect(() =>
      compose([{ ...ok, manifest: { ...ok.manifest, id: "BAD_ID" } }], {
        store: EventStoreMemory,
        granted: new Set(),
      }),
    ).toThrow(/lowercase kebab/)
  })

  test("an undeclared route registration kills the boot", () => {
    expect(() =>
      compose([{
        ...ok,
        setup: (ctx) => ctx.route({ method: "GET", path: "/x" }, () => HttpResponse.json({})),
      }], { store: EventStoreMemory, granted: new Set() }),
    ).toThrow(/not declared/)
  })
})

describe("capability gate (was D3/D4)", () => {
  const gated: Plugin = {
    manifest: {
      id: "t1",
      version: "1",
      events: [],
      capabilities: ["t1:ping"],
      routes: [{ method: "GET", path: "/t1/ping", capability: "t1:ping" }],
    },
    setup: (ctx) =>
      ctx.route({ method: "GET", path: "/t1/ping" }, () =>
        HttpResponse.json({ pong: true })),
  }

  test("declared but not granted → 403; default allowlist is empty (fail closed)", async () => {
    const res = await call(serve([gated]), "/t1/ping")
    expect(res.status).toBe(403)
  })

  test("granted (declared ∩ allowlist) → handler runs", async () => {
    const res = await call(serve([gated], new Set(["t1:ping"])), "/t1/ping")
    expect(res.status).toBe(200)
  })

  test("model:call is never grantable (was D4)", () => {
    const bad: Plugin = {
      manifest: { id: "t2", version: "1", events: [], capabilities: ["model:call"], routes: [] },
      setup: () => {},
    }
    expect(() => compose([bad], { store: EventStoreMemory, granted: new Set(["model:call"]) }))
      .toThrow(/never grantable/)
  })
})

describe("event provenance (was D10)", () => {
  const emitter: Plugin = {
    manifest: {
      id: "t1",
      version: "1",
      events: ["ticked"],
      capabilities: [],
      routes: [],
    },
    setup: () => {},
  }

  test("ctx.append prefixes the plugin id", async () => {
    const ctx = ctxOf(emitter)
    const stored = await Effect.runPromise(
      Effect.provide(
        ctx.append("ticked", { schemaVersion: 1, actor: "human:dev", payload: null }),
        EventStoreMemory,
      ),
    )
    expect(stored.type).toBe("t1:ticked")
  })

  test("ctx.append refuses undeclared event names", async () => {
    const ctx = ctxOf(emitter)
    const rejected = await Effect.runPromise(
      Effect.provide(
        Effect.flip(ctx.append("undeclared", { schemaVersion: 1, actor: "a", payload: null })),
        EventStoreMemory,
      ),
    )
    expect(rejected).toMatchObject({ _tag: "UndeclaredEvent", type: "t1:undeclared" })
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
    setup: (ctx) => ctx.route({ method: "GET", path: "/t1/flaky" }, () => Effect.fail(new Flaky({}))),
  }

  test("3 failures fail-closed the plugin; later calls are 503 without dispatch", async () => {
    const store = makeMemoryStore()
    const h = HttpRouter.toWebHandler(
      compose([flaky], { granted: new Set() }).pipe(
        Layer.provide(Layer.succeed(EventStore, store)),
      ),
    ).handler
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
