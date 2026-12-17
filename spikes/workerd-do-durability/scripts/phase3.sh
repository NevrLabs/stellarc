#!/usr/bin/env bash
# Phase 3 on fxbuilder: private Node >= 22.19 for wrangler, user-space strace for the fsync probe,
# then wrangler dev parity + whoami. Nothing installed outside this directory.
set -uo pipefail
export PATH="$HOME/.local/bin:$PATH"
export WRANGLER_SEND_METRICS=false CI=1
cd "$HOME/ci/workerd-do-durability" || exit 9
mkdir -p results .tools
NODE_VER=v22.21.1
if [ ! -x .tools/node/bin/node ]; then
  curl -sfL "https://nodejs.org/dist/$NODE_VER/node-$NODE_VER-linux-x64.tar.xz" -o .tools/node.tar.xz &&
  curl -sfL "https://nodejs.org/dist/$NODE_VER/SHASUMS256.txt" | grep "node-$NODE_VER-linux-x64.tar.xz" | awk '{print $1"  .tools/node.tar.xz"}' | sha256sum -c - &&
  mkdir -p .tools/node && tar -xJf .tools/node.tar.xz -C .tools/node --strip-components=1
fi
export PATH="$PWD/.tools/node/bin:$PATH"
echo "node (wrangler runs): $(node --version)" | tee -a results/versions.txt
B=node_modules/@cloudflare/workerd-linux-64/bin/workerd
W=node_modules/.bin/wrangler
echo "wrangler: $($W --version 2>&1 | grep -m1 -oE '[0-9]+\.[0-9]+\.[0-9]+')" | tee -a results/versions.txt

if [ ! -x .tools/strace/usr/bin/strace ]; then
  (cd .tools && apt-get download strace >/dev/null 2>&1 && dpkg-deb -x strace_*.deb strace)
fi
ST=.tools/strace/usr/bin/strace
echo "== fsync probe (strace)" | tee results/fsync-probe.txt
if [ -x "$ST" ] && $ST -V >/dev/null 2>&1; then
  $ST -V | head -1 | tee -a results/fsync-probe.txt
  rm -rf .data/fsync && mkdir -p .data/fsync
  $ST -f -c -e trace=fsync,fdatasync,sync_file_range,msync -o results/fsync-strace.txt \
    $B serve config.capnp --directory-path do-disk="$PWD/.data/fsync" --socket-addr http=127.0.0.1:18790 > .data/fsync.log 2>&1 &
  SPID=$!
  SEQ_BASE=0 node driver/parity.mjs http://127.0.0.1:18790 400 >> results/fsync-probe.txt 2>&1
  WPID=$(pgrep -f 'socket-addr http=127.0.0.1:18790' | grep -v "^$SPID$" | head -1)
  kill -TERM "$WPID"; wait $SPID 2>/dev/null
  cat results/fsync-strace.txt | tee -a results/fsync-probe.txt
else
  echo "strace unavailable (apt-get download / run failed): $($ST -V 2>&1 | head -2)" | tee -a results/fsync-probe.txt
fi

echo "== wrangler dev parity"
rm -rf .data/wrangler
$W dev --ip 127.0.0.1 --port 18789 --persist-to .data/wrangler > results/wrangler-dev.log 2>&1 &
WDPID=$!
SEQ_BASE=0 node driver/parity.mjs http://127.0.0.1:18789 400 > results/parity-wrangler-dev.txt 2>&1
echo "parity exit=$?" >> results/parity-wrangler-dev.txt
cat results/parity-wrangler-dev.txt
kill $WDPID; wait $WDPID 2>/dev/null
pkill -f 'port 18789' ; sleep 1
tail -25 results/wrangler-dev.log

echo "== cloudflare auth probe"
{ env | grep -E '^(CLOUDFLARE|CF)_' | sed 's/=.*/=<set>/'; ls ~/.config/.wrangler/config 2>&1; } > results/wrangler-whoami.txt
$W whoami >> results/wrangler-whoami.txt 2>&1; echo "whoami exit=$?" >> results/wrangler-whoami.txt
cat results/wrangler-whoami.txt
echo PHASE3-DONE
