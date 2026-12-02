// Boot composition (was D7): one boot generation = kernel compose + server
// layer, launched once. Plugin membership is the registry array below —
// nothing loads after boot. The store is provided at the OUTERMOST layer —
// provide-inside-the-app-layer builds but never reaches request context.
// Postgres is required; there is no embedded or SQLite fallback.
import { BunHttpServer, BunRuntime } from "@effect/platform-bun"
import { Layer } from "effect"
import { HttpRouter } from "effect/http"
import { EventStorePg } from "./events.ts"
import { compose } from "./kernel.ts"
import { kernelPlugin } from "./plugins/kernel.ts"

const port = Number(process.env.PORT ?? 3000)
const dsn = process.env.DATABASE_URL
if (!dsn) {
  console.error("DATABASE_URL is required (Postgres is the only store)")
  process.exit(1)
}
// D3: the plane's capability ceiling. Default empty = fail closed.
const granted = new Set(
  (process.env.STELLARC_CAPS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
)
// D12: bearer token → principal. Default empty = every mutation 401s.
const principals = new Map(
  (process.env.STELLARC_PRINCIPALS ?? "")
    .split(",").map((s) => s.trim()).filter(Boolean)
    .map((pair) => {
      const at = pair.indexOf("=")
      return at > 0 ? [pair.slice(at + 1), pair.slice(0, at)] as const : undefined
    })
    .filter((p): p is readonly [string, string] => p !== undefined),
)

const store = EventStorePg(dsn) // one pool; same layer value both places
const App = compose([kernelPlugin], { granted, principals, store })

const Server = HttpRouter.serve(App).pipe(
  Layer.provide(store),
  Layer.provide(BunHttpServer.layer({ port })),
)

BunRuntime.runMain(Layer.launch(Server))
