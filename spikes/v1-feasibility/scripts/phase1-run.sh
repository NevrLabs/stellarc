#!/usr/bin/env bash
# Phase 1 on fxbuilder: bundle (wrangler dry-run), size vs limits, codegen grep, startup profile,
# workerd startup + per-request CPU (schedstat), driver run on workerd, then on wrangler dev.
set -uo pipefail
cd "$HOME/ci/v1-feasibility" || exit 9
export PATH="$PWD/.tools/node/bin:$PATH" WRANGLER_SEND_METRICS=false CI=1
B=node_modules/@cloudflare/workerd-linux-64/bin/workerd
W=node_modules/.bin/wrangler
PGPORT=25432
mkdir -p results .data

echo "== bundle" | tee results/bundle.txt
rm -rf dist dist-min
$W deploy --dry-run --outdir dist 2>&1 | grep -vE '^\s*$' | tee -a results/bundle.txt
$W deploy --dry-run --minify --outdir dist-min 2>&1 | grep -E 'Total Upload|error|ERROR' | sed 's/^/[minified] /' | tee -a results/bundle.txt
{
  for f in dist/worker.js dist-min/worker.js; do
    echo "$f raw=$(stat -c %s $f) gzip9=$(gzip -9c $f | wc -c) brotli=$(command -v brotli >/dev/null && brotli -c $f | wc -c || echo n/a)"
  done
  echo "limits (compressed): free 3 MiB = 3145728, paid 10 MiB = 10485760"
  echo "codegen call sites in bundle (eval/Function constructor; method defs like 'eval(ctx) {' excluded):"
  python3 - <<'PY'
import re
s = open("dist/worker.js").read()
marks = [(m.start(), m.group(1)) for m in re.finditer(r"^// ((?:node_modules/(?:@[^/]+/)?[^/]+)|src)/", s, re.M)]
pat = re.compile(r"new Function\(|(?<![\w$.])Function\(|(?<![\w$.])eval\((?![\w, ]*\)\s*\{)")
for m in pat.finditer(s):
    owner = max((p for p in marks if p[0] <= m.start()), default=(0, "(prelude)"))[1]
    line = s.count("\n", 0, m.start()) + 1
    print(f"  {owner}:{line}: {s[max(0, m.start()-60):m.end()+40].strip()!r}")
PY
  echo "password KDF in bundle: node:crypto scrypt path (password.node) present=$(grep -c 'utils/dist/password.node.mjs' dist/worker.js) / @noble/hashes scrypt present=$(grep -c 'noble/hashes/esm/scrypt\|noble/hashes/scrypt' dist/worker.js)"
  echo "top contributors (bytes of unminified bundle by package path comment):"
  python3 - <<'PY'
import re, collections
s = open("dist/worker.js").read()
sizes = collections.Counter(); cur = "(prelude)"; last = 0
for m in re.finditer(r"^// (node_modules/(?:@[^/]+/)?[^/]+|src)/", s, re.M):
    sizes[cur] += m.start() - last; cur = m.group(1); last = m.start()
sizes[cur] += len(s) - last
for k, v in sizes.most_common(15): print(f"  {v:>9}  {k}")
PY
} | tee -a results/bundle.txt

echo "== wrangler check startup (CPU profile of script startup)" | tee results/startup-profile.txt
$W check startup --outfile .data/startup.cpuprofile 2>&1 | tail -5 | tee -a results/startup-profile.txt
python3 - <<'PY' | tee -a results/startup-profile.txt
import json, os
p = ".data/startup.cpuprofile"
if not os.path.exists(p): print("no profile produced"); raise SystemExit
d = json.load(open(p))
print(f"profile wall span: {(d['endTime'] - d['startTime'])/1000:.1f} ms, samples: {len(d['samples'])}, sampled time: {sum(d['timeDeltas'])/1000:.1f} ms")
idle = {n['id'] for n in d['nodes'] if n['callFrame']['functionName'] in ('(idle)', '(program)', '(garbage collector)')}
gc = {n['id'] for n in d['nodes'] if n['callFrame']['functionName'] == '(garbage collector)'}
busy = sum(dt for s, dt in zip(d['samples'], d['timeDeltas']) if s not in idle - gc)
print(f"non-idle sampled time (incl. GC): {busy/1000:.1f} ms")
PY
echo "self time by bundle package:" | tee -a results/startup-profile.txt
python3 scripts/startup-breakdown.py .data/startup.cpuprofile | tee -a results/startup-profile.txt

echo "== postgres"
docker rm -f spike-v1-pg >/dev/null 2>&1
docker run -d --rm --name spike-v1-pg --network host -e POSTGRES_USER=spike -e POSTGRES_PASSWORD=spike -e POSTGRES_DB=spike \
  postgres:16 -c port=$PGPORT >/dev/null || exit 7
for i in $(seq 60); do docker exec spike-v1-pg pg_isready -q -p $PGPORT -U spike && break; sleep 1; done

cpu_ns() { cat /proc/"$1"/task/*/schedstat 2>/dev/null | awk '{s+=$1} END{printf "%d", s}'; }
ms() { awk -v a="$1" -v b="$2" 'BEGIN{printf "%.1f", (b-a)/1e6}'; }
start_workerd() { # $1 config  $2 port  $3 disk
  local args=(serve "$1" --socket-addr http=127.0.0.1:"$2")
  [ -n "${3:-}" ] && args+=(--directory-path do-disk="$3")
  $B "${args[@]}" > ".data/workerd-$2.log" 2>&1 & WPID=$!
  for i in $(seq 2000); do curl -sf "http://127.0.0.1:$2/health" -o /dev/null && break; curl -sf "http://127.0.0.1:$2/" -o /dev/null && break; sleep 0.005; done
}
post() { curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -H "origin: http://127.0.0.1:$1" -X POST "http://127.0.0.1:$1$2" -d "$3"; }

echo "== workerd CPU" | tee results/cpu-workerd.txt
{
  for run in 1 2 3; do
    start_workerd workerd/baseline.capnp 18801; b=$(cpu_ns $WPID); kill $WPID; wait $WPID 2>/dev/null
    rm -rf .data/cpu && mkdir -p .data/cpu
    start_workerd config.capnp 18802 "$PWD/.data/cpu"; s=$(cpu_ns $WPID)
    echo "run $run: startup-to-first-response CPU: baseline(empty worker)=$(ms 0 $b) ms  bundle=$(ms 0 $s) ms  delta=$(ms $b $s) ms"
    P=18802; E="cpu$run-$(date +%s%N)@spike.test"; BODY="{\"email\":\"$E\",\"password\":\"correct horse battery\",\"name\":\"c\"}"
    t=$(cpu_ns $WPID); c=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$P/pg/setup); u=$(cpu_ns $WPID); echo "  pg/setup        http=$c cpu=$(ms $t $u) ms"
    for st in do pg; do
      t=$(cpu_ns $WPID); c=$(post $P /$st/api/auth/sign-up/email "$BODY"); u=$(cpu_ns $WPID); echo "  $st sign-up      http=$c cpu=$(ms $t $u) ms"
      t=$(cpu_ns $WPID); c=$(post $P /$st/api/auth/sign-in/email "$BODY"); u=$(cpu_ns $WPID); echo "  $st sign-in      http=$c cpu=$(ms $t $u) ms"
      t=$(cpu_ns $WPID); c=$(post $P /$st/api/auth/sign-in/email "${BODY/battery/wrong}"); u=$(cpu_ns $WPID); echo "  $st bad-password http=$c cpu=$(ms $t $u) ms"
    done
    for q in only=allow only=pathological_nested_comprehension only=pathological_huge_ast unguarded=10 unguarded=20; do
      t=$(cpu_ns $WPID); c=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$P/cel?$q"); u=$(cpu_ns $WPID); echo "  cel $q http=$c cpu=$(ms $t $u) ms"
    done
    kill $WPID; wait $WPID 2>/dev/null
  done
  echo "(CPU = sum of /proc/<workerd>/task/*/schedstat on-CPU ns, whole process incl. runtime threads; HTTP client is curl)"
} 2>&1 | tee -a results/cpu-workerd.txt

echo "== driver on workerd"
rm -rf .data/wd && mkdir -p .data/wd
start_workerd config.capnp 18803 "$PWD/.data/wd"
node driver/run.mjs http://127.0.0.1:18803 workerd > results/run-workerd.txt 2> results/run-workerd.stderr.txt
echo "driver exit=$?" >> results/run-workerd.txt
kill $WPID; wait $WPID 2>/dev/null
tail -3 results/run-workerd.txt; tail -5 .data/workerd-18803.log | tee results/workerd.log.tail.txt

echo "== driver on wrangler dev"
rm -rf .data/wrangler
$W dev --ip 127.0.0.1 --port 18804 --persist-to .data/wrangler > results/wrangler-dev.log 2>&1 & DPID=$!
node driver/run.mjs http://127.0.0.1:18804 wrangler-dev > results/run-wrangler-dev.txt 2> results/run-wrangler-dev.stderr.txt
echo "driver exit=$?" >> results/run-wrangler-dev.txt
kill $DPID; wait $DPID 2>/dev/null; pkill -f 'wrangler dev --ip 127.0.0.1 --port 18804'
tail -3 results/run-wrangler-dev.txt

echo "== postgres readback" | tee results/pg-readback.txt
docker exec spike-v1-pg psql -U spike -p $PGPORT -d spike -c '\dt' -c 'select email, email_verified, created_at from "user" order by created_at' \
  -c 'select count(*) as sessions from "session"' -c 'select provider_id, length(password) as hash_len from "account"' -c 'select id, version, body, updated_at from item order by id' 2>&1 | tee -a results/pg-readback.txt
docker rm -f spike-v1-pg >/dev/null
echo PHASE1-DONE
