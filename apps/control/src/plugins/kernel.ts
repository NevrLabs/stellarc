// First-party kernel plugin — proof of D5: even the event-log HTTP surface is
// a plugin with a manifest, granted capabilities, and no backdoor. The store
// itself stays kernel-owned (was D6); this only exposes it over the wire.
// The actor is stamped from the credential inside auth.append — the request
// body cannot claim one (was D12).
import { Effect, Result, Schema, SchemaIssue } from "effect"
import { HttpServerResponse } from "effect/http"
import { AppendEventSchema, EventStore } from "../events.ts"
import type { Plugin } from "../kernel.ts"

const PREFIX = "kernel:"

export const kernelPlugin: Plugin = {
  manifest: {
    id: "kernel",
    version: "0.1.0",
    events: ["booted"],
    capabilities: ["events:append"],
    routes: [
      // Reading the log is observation — ungated in this slice.
      { method: "GET", path: "/v1/events" },
      { method: "POST", path: "/v1/events", capability: "events:append" },
    ],
  },
  setup: (ctx) => {
    ctx.route({ method: "POST", path: "/v1/events" }, (req, auth) =>
      Effect.gen(function* () {
        const body = yield* req.json
        const decoded = Schema.decodeUnknownResult(AppendEventSchema)(body)
        if (Result.isFailure(decoded)) {
          return yield* HttpServerResponse.json(
            { error: SchemaIssue.makeFormatterDefault()(decoded.failure.issue) },
            { status: 400 },
          )
        }
        // Only this plugin's own namespace is appendable through this route.
        if (!decoded.success.type.startsWith(PREFIX)) {
          return yield* HttpServerResponse.json(
            { error: "this route appends kernel:* events only" },
            { status: 400 },
          )
        }
        const stored = yield* auth.append(decoded.success.type.slice(PREFIX.length), {
          schemaVersion: decoded.success.schemaVersion,
          payload: decoded.success.payload,
        })
        return yield* HttpServerResponse.json(
          { seq: stored.seq, id: stored.id, type: stored.type, actor: stored.actor },
          { status: 201 },
        )
      }))

    ctx.route({ method: "GET", path: "/v1/events" }, () =>
      Effect.gen(function* () {
        const events = yield* EventStore.use((s) => s.read(100))
        return yield* HttpServerResponse.json(events)
      }))
  },
}
