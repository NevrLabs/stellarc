# Open-source workerd config running wrangler's bundle (dist/worker.js) of the same src/worker.js.
# Run: workerd serve config.capnp --directory-path do-disk=<abs dir> [--socket-addr http=127.0.0.1:<port>]
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .mainWorker),
    (name = "do-disk", disk = (path = ".data/do", writable = true)),
    # Default outbound allows only public addresses; the spike Postgres is on loopback.
    (name = "net", network = (allow = ["public", "private", "local"])),
  ],
  sockets = [ (name = "http", address = "127.0.0.1:8787", http = (), service = "main") ],
);

const mainWorker :Workerd.Worker = (
  modules = [ (name = "worker.js", esModule = embed "dist/worker.js") ],
  compatibilityDate = "2026-12-01",
  compatibilityFlags = ["nodejs_compat"],
  bindings = [
    (name = "ORG", durableObjectNamespace = "OrgDO"),
    (name = "BETTER_AUTH_SECRET", text = "spike-only-secret-not-for-production-0123456789"),
    (name = "PG_URL", text = "postgres://spike:spike@127.0.0.1:25432/spike"),
  ],
  durableObjectNamespaces = [ (className = "OrgDO", uniqueKey = "stellarc-v1-org", enableSql = true) ],
  durableObjectStorage = (localDisk = "do-disk"),
  globalOutbound = "net",
);
