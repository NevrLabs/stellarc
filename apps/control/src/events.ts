// The event log — the sole truth. The charter corpus was removed from the
// repo (2026-12-02, git 9b424e8a); its decisions now live here as code:
// - Append-only, forever: this module exposes append/read only. There is no
//   update or delete path, by construction. (was D10)
// - Every event type is namespaced `pluginId:type`; every event carries a
//   non-optional actor — anonymous actions do not typecheck past the wire
//   decode. (was D10/D12)
// - `schemaVersion` on the envelope; reader-side upcasting comes later.
//   (was D19)
// - Postgres is the only production store. The in-memory store exists for
//   tests only — never point main.ts at it.
import { Context, Data, Effect, Layer, Redacted, Schema } from "effect"
import { SqlError } from "effect/sql"
import { PgClient } from "@effect/sql-pg"

/** `pluginId:type` — exactly one colon, namespace lowercase. (was D10) */
export type EventName = string

export const EventNameSchema = Schema.String.check(
  Schema.makeFilter(
    (s) =>
      /^[a-z][a-z0-9-]*:[a-zA-Z0-9_.-]+$/.test(s) ||
      "event type must be namespaced as pluginId:type",
  ),
)

const IntSchema = Schema.Finite.check(
  Schema.makeFilter((n) => Number.isInteger(n) || "must be an integer"),
)

/** Wire shape for an append. The actor is NOT on the wire — it comes from the
 *  credential (was D12; see kernel.ts RequestAuth). */
export const AppendEventSchema = Schema.Struct({
  type: EventNameSchema,
  schemaVersion: IntSchema,
  payload: Schema.Unknown,
})
export interface AppendEvent {
  readonly type: EventName
  readonly schemaVersion: number
  readonly actor: string
  readonly payload: unknown
}

export interface StoredEvent extends AppendEvent {
  readonly seq: number
  readonly id: string
  readonly createdAt: string
}

export class StoreError extends Data.TaggedError("StoreError")<{
  readonly cause: unknown
}> {}

export interface EventStoreImpl {
  readonly append: (event: AppendEvent) => Effect.Effect<StoredEvent, StoreError>
  readonly read: (limit: number) => Effect.Effect<ReadonlyArray<StoredEvent>, StoreError>
}

export class EventStore extends Context.Service<EventStore, EventStoreImpl>()(
  "control/EventStore",
) {}

// ponytail: IF NOT EXISTS bootstrap — a real migration ledger (checksummed,
// owner-run) when the first schema change lands; this only ever creates.
const ensureTable = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  return yield* sql`CREATE TABLE IF NOT EXISTS events (
    seq bigserial PRIMARY KEY,
    id uuid NOT NULL UNIQUE,
    plugin_id text NOT NULL,
    type text NOT NULL,
    schema_version integer NOT NULL,
    actor text NOT NULL,
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  )`
})

/** Postgres-backed store — production. Reads/writes only via this layer. */
export const EventStorePg = (dsn: string): Layer.Layer<EventStore, SqlError.SqlError> =>
  EventStorePgImpl.pipe(Layer.provide(PgClient.layer({
    url: Redacted.make(dsn),
    connectTimeout: "5 seconds",
    acquireTimeout: "5 seconds",
  })))

const EventStorePgImpl = Layer.effect(
  EventStore,
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    yield* ensureTable
    const toStored = (
      row: { readonly seq: string; readonly id: string; readonly created_at: Date },
      event: AppendEvent,
    ): StoredEvent => ({
      ...event,
      seq: Number(row.seq),
      id: row.id,
      createdAt: row.created_at.toISOString(),
    })
    return {
      append: (event) =>
        Effect.gen(function* () {
          const at = event.type.indexOf(":")
          const pluginId = event.type.slice(0, at)
          const name = event.type.slice(at + 1)
          const rows = yield* sql<{ readonly seq: string; readonly id: string; readonly created_at: Date }>`
            INSERT INTO events (id, plugin_id, type, schema_version, actor, payload)
            VALUES (${crypto.randomUUID()}, ${pluginId}, ${name}, ${event.schemaVersion}, ${event.actor}, ${sql.json(event.payload)})
            RETURNING seq, id, created_at
          `.pipe(Effect.mapError((cause) => new StoreError({ cause })))
          return toStored(rows[0], event)
        }),
      read: (limit) =>
        sql<{ readonly seq: string; readonly id: string; readonly type: string; readonly schema_version: number; readonly actor: string; readonly payload: unknown; readonly created_at: Date }>`
          SELECT seq, id, plugin_id || ':' || type AS type, schema_version, actor, payload, created_at
          FROM events ORDER BY seq DESC LIMIT ${limit}
        `.pipe(
          Effect.mapError((cause) => new StoreError({ cause })),
          Effect.map((rows) =>
            rows.map((r) => toStored(r, {
              type: r.type,
              schemaVersion: r.schema_version,
              actor: r.actor,
              payload: r.payload,
            })),
          ),
        ),
    }
  }),
)

/** Tests only. Never wire this into main.ts. */
export const makeMemoryStore = (): EventStoreImpl => {
  let nextSeq = 1
  const events: Array<StoredEvent> = []
  const lift = <A>(t: () => A): Effect.Effect<A, StoreError> => Effect.try({
    try: t,
    catch: (cause) => new StoreError({ cause }),
  })
  return {
    append: (event) =>
      lift(() => {
        const stored: StoredEvent = {
          ...event,
          seq: nextSeq++,
          id: crypto.randomUUID(),
          createdAt: new Date().toISOString(),
        }
        events.push(stored)
        return stored
      }),
    read: (limit) => lift(() => events.slice(-limit).reverse()),
  }
}

export const EventStoreMemory: Layer.Layer<EventStore> = Layer.succeed(
  EventStore,
  makeMemoryStore(),
)
