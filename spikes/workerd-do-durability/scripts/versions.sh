#!/usr/bin/env bash
# Exact tool versions used by the runs (fxbuilder).
cd "$HOME/ci/workerd-do-durability" || exit 9
export PATH="$HOME/.local/bin:$PATH"
N=.tools/node/bin/node
echo "host: $(uname -n) linux $(uname -r) $(nproc)cpu $(free -g | awk '/Mem:/{print $2"G"}') glibc=$(ldd --version | head -1 | awk '{print $NF}') fs=$(df -T . | tail -1 | awk '{print $2}')"
echo "workerd binary: $(node_modules/@cloudflare/workerd-linux-64/bin/workerd --version | tr '\n' ' ')(npm workerd@$($N -p 'require("./node_modules/workerd/package.json").version'))"
echo "wrangler: $($N -p 'require("./node_modules/wrangler/package.json").version')  miniflare: $($N -p 'require("./node_modules/miniflare/package.json").version')  wrangler's workerd dep: $($N -p 'require("./node_modules/wrangler/package.json").dependencies.workerd')"
echo "node (drivers + crash loop): $($HOME/.local/bin/node --version)  node (wrangler, private .tools): $($N --version)  npm: $($HOME/.local/bin/npm --version)"
echo "strace (fsync probe, user-space extract of Debian pkg): $(.tools/strace/usr/bin/strace -V | head -1)"
