#!/usr/bin/env bash
# Phase 1 on fxbuilder: isolated install, versions, workerd smoke + parity.
set -uo pipefail
export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"
cd "$HOME/ci/workerd-do-durability" || exit 9
mkdir -p results
echo "== npm prefix check"; echo "pwd=$(pwd -P) prefix=$(npm prefix)"
[ "$(npm prefix)" = "$(pwd -P)" ] || { echo ABORT-prefix; exit 9; }
if [ ! -d node_modules/wrangler ]; then
  npm install --prefix "$PWD" --no-audit --no-fund --loglevel=error 2>&1 | tail -5
fi
{
  echo "host: $(uname -n) $(uname -r) $(nproc)cpu $(free -g | awk '/Mem:/{print $2"G"}') glibc=$(ldd --version | head -1 | awk '{print $NF}')"
  echo "fs: $(df -T . | tail -1 | awk '{print $2, $1}')"
  echo "node: $(node --version)  npm: $(npm --version)  bun: $(bun --version)"
  echo "workerd: $(node_modules/@cloudflare/workerd-linux-64/bin/workerd --version)"
  echo "wrangler: $(node_modules/.bin/wrangler --version 2>/dev/null | tail -1)"
  echo "miniflare(dep of wrangler): $(node -p 'require("./node_modules/miniflare/package.json").version')"
  echo "workerd used by wrangler: $(node -p 'require("./node_modules/wrangler/node_modules/workerd/package.json").version' 2>/dev/null || node -p 'require("./node_modules/workerd/package.json").version') (hoisted check)"
  ls node_modules/miniflare/node_modules 2>/dev/null | grep -q workerd && echo "miniflare nests its own workerd: $(node -p 'require("./node_modules/miniflare/node_modules/workerd/package.json").version')"
} | tee results/versions.txt

echo "== workerd smoke"
rm -rf .data/smoke && mkdir -p .data/smoke
B=node_modules/@cloudflare/workerd-linux-64/bin/workerd
$B serve config.capnp --directory-path do-disk="$PWD/.data/smoke" --socket-addr http=127.0.0.1:18788 > results/smoke.workerd.log 2>&1 &
PID=$!
for i in $(seq 100); do curl -sf http://127.0.0.1:18788/health >/dev/null && break; sleep 0.1; done
curl -s -XPOST http://127.0.0.1:18788/write -d '{"seq":1}'; echo
curl -s -XPOST http://127.0.0.1:18788/d1/write -d '{"seq":3}'; echo
curl -s http://127.0.0.1:18788/dump | head -c 400; echo
curl -s http://127.0.0.1:18788/d1/dump | head -c 300; echo
echo "== parity on workerd"
SEQ_BASE=1000 node driver/parity.mjs http://127.0.0.1:18788 400 2>&1 | tee results/parity-workerd.txt
kill $PID; wait $PID 2>/dev/null
echo "== workerd log"; tail -30 results/smoke.workerd.log
find .data/smoke -type f | head; 
