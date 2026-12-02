// Boot composition (was D7): one boot generation = router + store + server
// layer, launched once. The kernel slices (plugin loader, authn/z) slot in as
// Layers around Server — never as a second process. Postgres is required;
// there is no embedded or SQLite fallback (the event log is the sole truth).
import { BunHttpServer, BunRuntime } from "@effect/platform-bun"
import { Layer } from "effect"
import { HttpRouter } from "effect/http"
import { EventStorePg } from "./events.ts"
import { App } from "./server.ts"

const port = Number(process.env.PORT ?? 3000)
const dsn = process.env.DATABASE_URL
if (!dsn) {
  console.error("DATABASE_URL is required (Postgres is the only store)")
  process.exit(1)
}

const Server = HttpRouter.serve(App).pipe(
  Layer.provide(BunHttpServer.layer({ port })),
  Layer.provide(EventStorePg(dsn)),
)

BunRuntime.runMain(Layer.launch(Server))
