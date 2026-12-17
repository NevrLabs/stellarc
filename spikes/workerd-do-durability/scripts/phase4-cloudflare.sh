#!/usr/bin/env bash
# Phase 4 on fxbuilder: deploy the SAME source to real Cloudflare, run the parity driver against
# the workers.dev URL, then delete the worker + D1 and prove it via the API. No kill test here.
# Credentials arrive ONLY on stdin (line 1: API token, line 2: account id) and live only in this
# process's environment; nothing is written to disk. Account id is redacted in saved output.
set -uo pipefail
IFS= read -r CLOUDFLARE_API_TOKEN && IFS= read -r CLOUDFLARE_ACCOUNT_ID || { echo "need token+account on stdin"; exit 2; }
export CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID WRANGLER_SEND_METRICS=false CI=1
cd "$HOME/ci/workerd-do-durability" || exit 9
export PATH="$PWD/.tools/node/bin:$PATH"   # wrangler needs Node >= 22.19
W=node_modules/.bin/wrangler
NAME=stellarc-spike-durability
A=$CLOUDFLARE_ACCOUNT_ID
red() { sed "s/$A/<account-id>/g"; }
api() { printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" |
  curl -sS -K - "https://api.cloudflare.com/client/v4/accounts/$A$1" "${@:2}"; }
mkdir -p results
OUT=results/cloudflare-run.txt
: > "$OUT"
log() { red | tee -a "$OUT"; }

{ echo "== versions"; echo "wrangler $($W --version 2>&1 | tail -1)"; echo "node (wrangler): $(node --version)"
  echo "node (driver): $($HOME/.local/bin/node --version)"; date -u +%FT%TZ; } | log

echo "== wrangler d1 create $NAME" | log
$W d1 create "$NAME" 2>&1 | log
DBID=$(api "/d1/database?name=$NAME" | python3 -c 'import json,sys; r=json.load(sys.stdin)["result"]; print(r[0]["uuid"] if r else "")')
echo "d1 uuid: ${DBID:-<none>}" | log
[ -n "$DBID" ] || { echo "ABORT: no D1 id" | log; exit 3; }

# Same wrangler.jsonc, only the placeholder D1 id swapped for the real one (deleted afterwards).
sed "s/00000000-0000-0000-0000-000000000000/$DBID/" wrangler.jsonc > wrangler.deploy.jsonc
echo "== diff wrangler.jsonc wrangler.deploy.jsonc" | log
diff wrangler.jsonc wrangler.deploy.jsonc | log

echo "== wrangler deploy -c wrangler.deploy.jsonc" | log
$W deploy -c wrangler.deploy.jsonc 2>&1 | log
URL=$(grep -oE "https://$NAME\.[a-z0-9-]+\.workers\.dev" "$OUT" | head -1)
echo "url: ${URL:-<none>}" | log

echo "== DO namespaces for $NAME after deploy" | log
api "/workers/durable_objects/namespaces?per_page=100" |
  python3 -c "import json,sys; print(json.dumps([n for n in json.load(sys.stdin)['result'] if n.get('script')=='$NAME']))" | log

if [ -n "$URL" ]; then
  # Fresh workers.dev routes propagate unevenly (attempts 1-2 got the worker's JSON once, then
  # "There is nothing here yet" / error 1042). Require 20 consecutive JSON health answers.
  echo "== preflight" | log
  ok=0; t=0
  while [ $ok -lt 20 ] && [ $t -lt 300 ]; do
    B=$(curl -s "$URL/health"); if [ "$B" = '{"ok":true}' ]; then ok=$((ok+1)); else ok=0; fi
    t=$((t+1)); sleep 1
  done
  echo "health: $ok consecutive {\"ok\":true} after $t probes (1/s)" | log
  # Worker-side view of every request during the run (status, outcome, exceptions). Raw tail
  # carries client IP headers, so only a reduced per-event summary is kept.
  $W tail "$NAME" --format json > .data/cf-tail.jsonl 2> .data/cf-tail.err &
  TPID=$!; sleep 8
  echo "== parity driver against $URL" | log
  SEQ_BASE=0 $HOME/.local/bin/node driver/parity.mjs "$URL" 400 > results/parity-cloudflare.txt 2>&1
  echo "parity exit=$?" >> results/parity-cloudflare.txt
  sleep 8; kill $TPID; pkill -f "tail $NAME --format"; wait $TPID 2>/dev/null
  python3 - .data/cf-tail.jsonl > results/cloudflare-tail-summary.txt <<'PY'
import json, sys, collections
evs = []
dec = json.JSONDecoder(); buf = open(sys.argv[1]).read(); i = 0
while i < len(buf):
    while i < len(buf) and buf[i].isspace(): i += 1
    if i >= len(buf): break
    try: o, i = dec.raw_decode(buf, i)
    except ValueError: break  # tail killed mid-event
    evs.append(o)
c = collections.Counter()
for e in evs:
    ev = e.get("event") or {}
    req = ev.get("request") or {}
    path = req.get("url", "").split(".workers.dev")[-1] or ("<alarm>" if "scheduledTime" in ev else "?")
    st = (ev.get("response") or {}).get("status")
    c[(e.get("outcome"), path.split("?")[0], st)] += 1
    if e.get("outcome") != "ok" or e.get("exceptions") or (st not in (None, 200)):
        print("NON-OK", json.dumps({"outcome": e.get("outcome"), "path": path, "status": st,
              "exceptions": e.get("exceptions"), "logs": e.get("logs")}))
print("events", len(evs))
for k, n in sorted(c.items(), key=lambda kv: -kv[1]): print(n, k)
PY
  cat results/cloudflare-tail-summary.txt | log
  echo "tail stderr: $(head -c 300 .data/cf-tail.err)" | log
  red < results/parity-cloudflare.txt > results/.p && mv results/.p results/parity-cloudflare.txt
  cat results/parity-cloudflare.txt | tee -a "$OUT"
fi

# Cleanup runs whatever happened above.
echo "== wrangler delete $NAME --force" | log
$W delete "$NAME" --force 2>&1 | log
echo "== wrangler d1 delete $NAME -y -c wrangler.deploy.jsonc" | log
$W d1 delete "$NAME" -y -c wrangler.deploy.jsonc 2>&1 | log
rm -f wrangler.deploy.jsonc

echo "== cleanup verification (Cloudflare API)" | log
{ printf 'GET /workers/scripts/%s -> ' "$NAME"
  api "/workers/scripts/$NAME" -o /dev/null -w '%{http_code}\n'
  printf 'GET /workers/scripts names: '
  api "/workers/scripts" | python3 -c 'import json,sys; print([s["id"] for s in json.load(sys.stdin)["result"]])'
  printf 'GET /d1/database?name=%s -> ' "$NAME"
  api "/d1/database?name=$NAME" | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"])'
  printf 'GET /d1/database/%s -> ' "$DBID"
  api "/d1/database/$DBID" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["success"], d["errors"])'
  printf 'GET /workers/durable_objects/namespaces (script=%s) -> ' "$NAME"
  api "/workers/durable_objects/namespaces?per_page=100" |
    python3 -c "import json,sys; print([n for n in json.load(sys.stdin)['result'] if n.get('script')=='$NAME'])"
} 2>&1 | log
echo PHASE4-DONE | log
