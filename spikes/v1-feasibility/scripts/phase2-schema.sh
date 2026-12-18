#!/usr/bin/env bash
# Generated DDL for both dialects from the ONE schema source (served by the bundle on workerd).
set -uo pipefail
cd "$HOME/ci/v1-feasibility" || exit 9
B=node_modules/@cloudflare/workerd-linux-64/bin/workerd
rm -rf .data/schema && mkdir -p .data/schema
$B serve config.capnp --directory-path do-disk="$PWD/.data/schema" --socket-addr http=127.0.0.1:18805 > .data/schema.log 2>&1 & P=$!
for i in $(seq 400); do curl -sf http://127.0.0.1:18805/health -o /dev/null && break; sleep 0.02; done
curl -s http://127.0.0.1:18805/schema | python3 -c 'import json,sys; d=json.load(sys.stdin); [print(f"-- {k}\n" + ";\n".join(v) + ";\n") for k, v in d.items()]' > results/schema-ddl.sql
kill $P; wait $P 2>/dev/null
cat results/schema-ddl.sql
