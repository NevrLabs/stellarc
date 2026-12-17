#!/usr/bin/env bash
# Phase 2 on fxbuilder: fsync probe, kill -9 crash loop, wrangler dev parity, Cloudflare auth probe.
set -uo pipefail
export PATH="$HOME/.local/bin:$PATH"
export WRANGLER_SEND_METRICS=false CI=1
cd "$HOME/ci/workerd-do-durability" || exit 9
mkdir -p results .data
B=node_modules/@cloudflare/workerd-linux-64/bin/workerd
W=node_modules/.bin/wrangler
echo "wrangler: $($W --version 2>&1 | grep -m1 -oE '[0-9]+\.[0-9]+\.[0-9]+')" >> results/versions.txt

echo "== fsync probe (strace)" | tee results/fsync-probe.txt
if command -v strace >/dev/null; then
  rm -rf .data/fsync && mkdir -p .data/fsync
  strace -f -c -e trace=fsync,fdatasync,sync_file_range,msync -o results/fsync-strace.txt \
    $B serve config.capnp --directory-path do-disk="$PWD/.data/fsync" --socket-addr http=127.0.0.1:18790 > .data/fsync.log 2>&1 &
  SPID=$!
  SEQ_BASE=0 node driver/parity.mjs http://127.0.0.1:18790 400 >> results/fsync-probe.txt 2>&1
  kill -INT $SPID; wait $SPID 2>/dev/null
  pkill -f 'socket-addr http=127.0.0.1:18790' ; sleep 1
  cat results/fsync-strace.txt | tee -a results/fsync-probe.txt
else
  echo "strace not installed on $(uname -n); fsync probe skipped" | tee -a results/fsync-probe.txt
fi

echo "== crash loop"
rm -rf .data/crash && node driver/crash.mjs "${ITER:-60}" "$PWD/.data/crash" > results/crash-workerd.txt 2>&1
echo "crash exit=$?" >> results/crash-workerd.txt
tail -40 results/crash-workerd.txt
echo "== offline sqlite integrity_check (workerd stopped)" | tee results/offline-integrity.txt
python3 - >> results/offline-integrity.txt 2>&1 <<'PY'
import glob, sqlite3
for f in sorted(glob.glob(".data/crash/*/*.sqlite")):
    c = sqlite3.connect(f"file:{f}?mode=ro", uri=True)
    print(f, c.execute("PRAGMA integrity_check").fetchone()[0], c.execute("PRAGMA journal_mode").fetchone()[0])
PY
ls -la .data/crash/*/ >> results/offline-integrity.txt
cat results/offline-integrity.txt

echo "== wrangler dev parity"
rm -rf .data/wrangler
$W dev --ip 127.0.0.1 --port 18789 --persist-to .data/wrangler > results/wrangler-dev.log 2>&1 &
WPID=$!
SEQ_BASE=0 node driver/parity.mjs http://127.0.0.1:18789 400 > results/parity-wrangler-dev.txt 2>&1
echo "parity exit=$?" >> results/parity-wrangler-dev.txt
cat results/parity-wrangler-dev.txt
kill $WPID; wait $WPID 2>/dev/null; pkill -f 'wrangler dev --ip 127.0.0.1 --port 18789'
tail -20 results/wrangler-dev.log

echo "== cloudflare auth probe"
env | grep -E '^(CLOUDFLARE|CF)_' | sed 's/=.*/=<set>/' > results/wrangler-whoami.txt
$W whoami >> results/wrangler-whoami.txt 2>&1; echo "whoami exit=$?" >> results/wrangler-whoami.txt
cat results/wrangler-whoami.txt
echo PHASE2-DONE
