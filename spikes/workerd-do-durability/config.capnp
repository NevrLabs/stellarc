# workerd (BYOC) config for the same source wrangler.jsonc deploys to Cloudflare.
# Run: workerd serve config.capnp --directory-path do-disk=<abs dir> [--socket-addr http=127.0.0.1:<port>]
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .mainWorker),
    (name = "d1", worker = .d1Worker),
    # Path is overridden per run with --directory-path; the default keeps `workerd serve config.capnp` usable.
    (name = "do-disk", disk = (path = ".data/do", writable = true)),
  ],
  sockets = [ (name = "http", address = "127.0.0.1:8787", http = (), service = "main") ],
);

const mainWorker :Workerd.Worker = (
  modules = [ (name = "worker.js", esModule = embed "src/worker.js") ],
  compatibilityDate = "2026-12-01",
  bindings = [
    (name = "LOG", durableObjectNamespace = "Log"),
    (name = "ALARM_MS", text = "200"),
    # D1-shaped binding: workerd's built-in D1 client module over a DO-SQLite service.
    (name = "DB", wrapped = (
      moduleName = "cloudflare-internal:d1-api",
      innerBindings = [ (name = "fetcher", service = "d1") ],
    )),
  ],
  durableObjectNamespaces = [ (className = "Log", uniqueKey = "stellarc-spike-durability-log", enableSql = true) ],
  durableObjectStorage = (localDisk = "do-disk"),
);

const d1Worker :Workerd.Worker = (
  modules = [ (name = "d1-shim.js", esModule = embed "workerd/d1-shim.js") ],
  compatibilityDate = "2026-12-01",
  bindings = [ (name = "D1DB", durableObjectNamespace = "D1Db") ],
  durableObjectNamespaces = [ (className = "D1Db", uniqueKey = "stellarc-spike-durability-d1", enableSql = true) ],
  durableObjectStorage = (localDisk = "do-disk"),
);
