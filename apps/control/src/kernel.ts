// The kernel spine. The charter corpus is git history (9b424e8a); its rules
// are enforced here, in code:
// - D7: plugin membership is fixed per boot generation — `compose()` receives
//   the registry array; nothing loads after boot.
// - D3/D4: manifests DECLARE routes/capabilities/events; the plane allowlist
//   (STELLARC_CAPS) is the ceiling; default empty = fail closed; `model:call`
//   is never grantable. Declared ∩ granted wins.
// - D5: first-party features are plugins like anyone else (see plugins/).
// - D10: auth.append forces this plugin's namespace and refuses undeclared
//   event types — provenance by construction.
// - D12: the actor comes from the credential (bearer → principal), never from
//   the request body — plugins cannot assert an actor. No credential on a
//   mutation-grade route = 401, before any gate or handler runs.
// - D13: kernel-wrapped dispatch counts handler failures; 3 in a row
//   quarantines the plugin (fail-closed 503s) and logs a quarantine event.
// ponytail: credentials are boot-time bearer tokens (STELLARC_PRINCIPALS,
// "name=token" pairs) — rotation is a redeploy, which IS D7 composition.
// Issued/OIDC credentials are a later slice; this already makes actors real.
import { Data, Effect, Layer, Schema } from "effect"
import type { HttpServerRequest } from "effect/http"
import { HttpRouter, HttpServerResponse } from "effect/http"
import { EventStore, type StoredEvent } from "./events.ts"

// D4 — the grantable ladder stops here.
const UNGRANTABLE = new Set(["model:call"])

const PluginIdSchema = Schema.String.check(Schema.makeFilter(
  (s) => /^[a-z][a-z0-9-]*$/.test(s) ||
    "plugin id must be lowercase kebab (it namespaces the plugin's events)",
))
const EventNamePartSchema = Schema.String.check(Schema.makeFilter(
  (s) => /^[a-zA-Z0-9_.-]+$/.test(s) ||
    "event name must be plugin-relative (kernel prefixes the plugin id)",
))
const CapabilitySchema = Schema.String.check(Schema.makeFilter(
  (s) => (/^[a-z][a-z0-9-]*(:[a-z0-9-]+)*$/.test(s) && !UNGRANTABLE.has(s)) ||
    "capability must be a lowercase colon path; model:call is never grantable",
))
const MethodSchema = Schema.String.check(Schema.makeFilter(
  (s) => ["GET", "POST", "PUT", "DELETE", "PATCH"].includes(s) || "unsupported method",
))

export const ManifestSchema = Schema.Struct({
  id: PluginIdSchema,
  version: Schema.NonEmptyString,
  events: Schema.Array(EventNamePartSchema),
  capabilities: Schema.Array(CapabilitySchema),
  routes: Schema.Array(Schema.Struct({
    method: MethodSchema,
    path: Schema.String.check(Schema.makeFilter(
      (s) => s.startsWith("/") || "route path must be absolute",
    )),
    capability: Schema.optionalKey(CapabilitySchema),
  })),
})
export type Manifest = typeof ManifestSchema.Type

/** Per-request authenticated context. The actor is derived from the
 *  credential by the kernel — handlers cannot claim one. */
export interface RequestAuth {
  readonly actor: string
  /** Appends `<pluginId>:<name>`; refuses names not in manifest.events (D10). */
  readonly append: (
    name: string,
    event: { readonly schemaVersion: number; readonly payload: unknown },
  ) => Effect.Effect<StoredEvent, unknown, EventStore>
}

export type PluginRouteHandler = (
  req: HttpServerRequest.HttpServerRequest,
  auth: RequestAuth,
) => Effect.Effect<HttpServerResponse.HttpServerResponse, unknown, EventStore>

/** Declared-and-granted route registration. The only way in (was D6). */
export interface PluginContext {
  /** Registers a manifest-declared route behind authn + capability gate. */
  readonly route: (def: { readonly method: string; readonly path: string }, handler: PluginRouteHandler) => void
}

export interface Plugin {
  /** Validated at boot; a bad manifest kills the boot generation (D7). */
  readonly manifest: Manifest
  /** Synchronous registration — composition at boot is static (D7). */
  readonly setup: (ctx: PluginContext) => void
}

export interface ComposeDeps {
  /** Plane-level capability ceiling (was D3). Default empty = fail closed. */
  readonly granted: ReadonlySet<string>
  /** Bearer token → principal name. Default empty = every mutation 401s. */
  readonly principals: ReadonlyMap<string, string>
  /** Used ONLY for the kernel's own quarantine event, provided explicitly at
   *  the use site — ambient request context is not guaranteed in every
   *  serving harness (serve vs toWebHandler differ; CI-verified). */
  readonly store: Layer.Layer<EventStore, unknown>
}

const quarantineResponse = () =>
  HttpServerResponse.json({ error: "plugin quarantined" }, { status: 503 })
const forbidden = (cap: string) =>
  HttpServerResponse.json({ error: `capability not granted: ${cap}` }, { status: 403 })
const unauthorized = () =>
  HttpServerResponse.json({ error: "valid credential required" }, { status: 401 })

export class UndeclaredEventError extends Data.TaggedError("UndeclaredEvent")<{
  readonly type: string
}> {}

export interface RegisteredRoute {
  readonly pluginId: string
  readonly method: string
  readonly path: string
  readonly capability?: string
}

const bearerOf = (req: HttpServerRequest.HttpServerRequest): string | undefined => {
  const h = req.headers["authorization"]
  return h !== undefined && h.startsWith("Bearer ") ? h.slice("Bearer ".length) : undefined
}

/** Boots one generation: validate manifests, wire gated routes, add healthz. */
export const compose = (plugins: readonly Plugin[], deps: ComposeDeps) => {
  const routes: Array<{
    pluginId: string
    method: string
    path: string
    // One-param: this is the kernel wrapper's shape — HttpRouter.route's
    // function-handler form takes only the request; auth is supplied inside.
    handler: (
      req: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse, unknown, EventStore>
  }> = []

  for (const plugin of plugins) {
    const manifest = Schema.decodeUnknownSync(ManifestSchema)(plugin.manifest)
    const state = { fails: 0, dead: false }
    const ownEvents = new Set(manifest.events.map((e) => `${manifest.id}:${e}`))

    const makeAuth = (actor: string): RequestAuth => ({
      actor,
      append: (name, event) => {
        const type = `${manifest.id}:${name}`
        if (!ownEvents.has(type)) {
          return Effect.fail(new UndeclaredEventError({ type }))
        }
        return EventStore.use((s) => s.append({ type, actor, ...event })).pipe(
          // Explicit provide: the append must work in every serving harness.
          Effect.provide(deps.store),
        )
      },
    })

    const ctx: PluginContext = {
      route: (def, handler) => {
        const declared = manifest.routes.find(
          (r) => r.method === def.method && r.path === def.path,
        )
        if (!declared) {
          throw new Error(
            `route ${def.method} ${def.path} is not declared in the manifest of ${manifest.id}`,
          )
        }
        const granted =
          !declared.capability ||
          (deps.granted.has(declared.capability) && manifest.capabilities.includes(declared.capability))
        routes.push({
          pluginId: manifest.id,
          method: declared.method,
          path: declared.path,
          handler: (req) => {
            if (state.dead) return quarantineResponse()
            // D12: identity from credential. A capability-bearing route is a
            // mutation-grade route — no credential = 401, before the gate.
            const token = bearerOf(req)
            let auth: RequestAuth
            if (token === undefined) {
              if (declared.capability) return unauthorized()
              auth = makeAuth("anonymous")
            } else {
              const actor = deps.principals.get(token)
              if (actor === undefined) return unauthorized()
              auth = makeAuth(actor)
            }
            if (!granted) return forbidden(declared.capability!)
            return handler(req, auth).pipe(
              Effect.catchCause((cause) => {
                // Root-cause visibility: the 500 must not swallow the reason.
                console.error(`[kernel] ${manifest.id} handler failed:`, cause)
                state.fails++
                if (state.fails < 3) {
                  return HttpServerResponse.json(
                    { error: "plugin handler failed" },
                    { status: 500 },
                  )
                }
                if (state.dead) return quarantineResponse()
                state.dead = true
                // D13: the quarantine itself is an event, attributed to the
                // kernel. Explicit provide — the recovery path must not depend
                // on the serving harness carrying ambient services.
                return EventStore.use((s) =>
                  s.append({
                    type: "kernel:plugin.quarantined",
                    schemaVersion: 1,
                    actor: "system:kernel",
                    payload: { plugin: manifest.id, failures: state.fails },
                  }),
                ).pipe(
                  Effect.provide(deps.store),
                  Effect.ignore,
                  Effect.flatMap(() => quarantineResponse()),
                )
              }),
            )
          },
        })
      },
    }
    plugin.setup(ctx)
  }

  return HttpRouter.addAll([
    HttpRouter.route("GET", "/healthz", HttpServerResponse.json({ ok: true })),
    ...routes.map((r) =>
      HttpRouter.route(
        r.method as "GET",
        r.path as Parameters<typeof HttpRouter.route>[1],
        // No cast on the handler: its EventStore requirement must survive into
        // the layer so the outermost provide (serve / toWebHandler call site)
        // actually satisfies it. Providing INSIDE the registration layers
        // built fine but never reached request context on newer Bun.
        r.handler,
      ),
    ),
  ])
}
