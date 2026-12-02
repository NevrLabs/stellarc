// The transit chokepoint. Slice 1: plain HTTP. Authn/z, MCP and WS fan-out
// attach here in later kernel slices — every surface routes through this
// router, never around it (was D6/D11).
import { Effect, Result, Schema, SchemaIssue } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"
import { AppendEventSchema, EventStore } from "./events.ts"

const badRequest = (message: string) =>
  HttpServerResponse.json({ error: message }, { status: 400 })

export const App = HttpRouter.addAll([
  HttpRouter.route("GET", "/healthz", HttpServerResponse.json({ ok: true })),
  HttpRouter.route("POST", "/v1/events", (req) =>
    Effect.gen(function* () {
      const body = yield* req.json
      const decoded = Schema.decodeUnknownResult(AppendEventSchema)(body)
      if (Result.isFailure(decoded)) {
        return yield* badRequest(
          SchemaIssue.makeFormatterDefault()(decoded.failure.issue),
        )
      }
      const stored = yield* EventStore.use((s) => s.append(decoded.success))
      return yield* HttpServerResponse.json(
        { seq: stored.seq, id: stored.id, type: stored.type },
        { status: 201 },
      )
    })),
  HttpRouter.route("GET", "/v1/events", () =>
    Effect.gen(function* () {
      const events = yield* EventStore.use((s) => s.read(100))
      return yield* HttpServerResponse.json(events)
    })),
])
