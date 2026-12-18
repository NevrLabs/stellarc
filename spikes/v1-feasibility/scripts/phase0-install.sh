#!/usr/bin/env bash
# Phase 0 on fxbuilder: private Node >= 22.19, isolated npm install (lockfile), versions.
set -uo pipefail
cd "$HOME/ci/v1-feasibility" || exit 9
mkdir -p results .tools
NODE_VER=v22.21.1
if [ ! -x .tools/node/bin/node ]; then
  [ -f "$HOME/ci/workerd-do-durability/.tools/node.tar.xz" ] && cp "$HOME/ci/workerd-do-durability/.tools/node.tar.xz" .tools/ ||
    curl -sfL "https://nodejs.org/dist/$NODE_VER/node-$NODE_VER-linux-x64.tar.xz" -o .tools/node.tar.xz
  curl -sfL "https://nodejs.org/dist/$NODE_VER/SHASUMS256.txt" | grep " node-$NODE_VER-linux-x64.tar.xz$" |
    awk '{print $1"  .tools/node.tar.xz"}' | sha256sum -c - || exit 8
  mkdir -p .tools/node && tar -xJf .tools/node.tar.xz -C .tools/node --strip-components=1
fi
export PATH="$PWD/.tools/node/bin:$PATH" WRANGLER_SEND_METRICS=false CI=1
echo "pwd=$(pwd -P) prefix=$(npm prefix)"; [ "$(npm prefix)" = "$(pwd -P)" ] || { echo ABORT-prefix; exit 9; }
if [ -d node_modules/wrangler ]; then echo "node_modules present (installed from package-lock.json); skipping install"
elif [ -f package-lock.json ]; then npm ci --prefix "$PWD" --no-audit --no-fund --loglevel=error
else npm install --prefix "$PWD" --no-audit --no-fund --loglevel=error; fi
v() { node -p "require('./node_modules/$1/package.json').version"; }
{
  echo "host: $(uname -n) linux $(uname -r) $(nproc)cpu $(free -g | awk '/Mem:/{print $2"G"}') fs=$(df -T . | tail -1 | awk '{print $2}')"
  echo "node: $(node --version)  npm: $(npm --version)"
  echo "workerd binary: $(node_modules/@cloudflare/workerd-linux-64/bin/workerd --version | tr '\n' ' ')(npm workerd@$(v workerd))"
  echo "wrangler: $(v wrangler)  miniflare: $(v miniflare)  wrangler's workerd dep: $(node -p "require('./node_modules/wrangler/package.json').dependencies.workerd")"
  for p in better-auth @better-auth/core @better-auth/drizzle-adapter @better-auth/oauth-provider drizzle-orm postgres @marcbachmann/cel-js @bufbuild/cel @bufbuild/re2 kysely jose zod; do echo "$p: $(v $p)"; done
  echo "postgres server: $(docker run --rm postgres:16 postgres --version 2>/dev/null)"
} | tee results/versions.txt
