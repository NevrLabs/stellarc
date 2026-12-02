// Boot composition (was D7): one boot generation = kernel compose + server
// layer, launched once. Plugin membership is the registry array below —
// nothing loads after boot. Postgres is required; there is no embedded or
// SQLite fallback (the event log is the sole truth).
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

const App = compose([kernelPlugin], { store: EventStorePg(dsn), granted })

const Server = HttpRouter.serve(App).pipe(
  Layer.provide(BunHttpServer.layer({ port })),
)

BunRuntime.runMain(Layer.launch(Server))
