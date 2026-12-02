import { describe, expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { AppendEventSchema, EventNameSchema, makeMemoryStore } from "./events.ts"

// One runnable check per decision encoded in events.ts.

describe("envelope schema", () => {
  const decode = (input: unknown) => Schema.decodeUnknownSync(AppendEventSchema)(input)

  test("accepts a namespaced event with an actor", () => {
    const e = decode({
      type: "kernel:booted",
      schemaVersion: 1,
      actor: "human:dev",
      payload: { ok: true },
    })
    expect(e.type).toBe("kernel:booted")
    expect(e.actor).toBe("human:dev")
  })

  test("rejects an un-namespaced type (was D10)", () => {
    expect(() =>
      decode({ type: "booted", schemaVersion: 1, actor: "a", payload: null }),
    ).toThrow(/pluginId:type/)
  })

  test("rejects an anonymous action (was D12)", () => {
    expect(() =>
      decode({ type: "kernel:booted", schemaVersion: 1, actor: "", payload: null }),
    ).toThrow()
  })

  test("rejects a fractional schemaVersion (was D19)", () => {
    expect(() =>
      decode({ type: "kernel:booted", schemaVersion: 1.5, actor: "a", payload: null }),
    ).toThrow(/integer/)
  })

  test("namespace must be lowercase, tail may carry case", () => {
    expect(Schema.decodeUnknownSync(EventNameSchema)("core-auth:session.started")).toBe(
      "core-auth:session.started",
    )
    expect(() => Schema.decodeUnknownSync(EventNameSchema)("Core:booted")).toThrow()
  })
})

describe("in-memory store (tests only)", () => {
  test("append assigns ordered seqs; read returns newest first", async () => {
    const store = makeMemoryStore()
    const a = await Effect.runPromise(store.append({
      type: "kernel:booted",
      schemaVersion: 1,
      actor: "human:dev",
      payload: null,
    }))
    const b = await Effect.runPromise(store.append({
      type: "kernel:booted",
      schemaVersion: 1,
      actor: "agent:orchestrator",
      payload: { gen: 2 },
    }))
    expect(a.seq).toBe(1)
    expect(b.seq).toBe(2)

    const events = await Effect.runPromise(store.read(10))
    expect(events.map((e) => e.seq)).toEqual([2, 1])
    expect(events[0].actor).toBe("agent:orchestrator")

    const limited = await Effect.runPromise(store.read(1))
    expect(limited.map((e) => e.seq)).toEqual([2])
  })
})
