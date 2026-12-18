using Workerd = import "/workerd/workerd.capnp";
# Baseline: workerd boot CPU with an empty worker, subtracted from the real bundle's startup.
const config :Workerd.Config = (
  services = [ (name = "main", worker = (
    modules = [ (name = "hello.js", esModule = embed "hello.js") ],
    compatibilityDate = "2026-12-01",
    compatibilityFlags = ["nodejs_compat"],
  )) ],
  sockets = [ (name = "http", address = "127.0.0.1:8787", http = (), service = "main") ],
);
