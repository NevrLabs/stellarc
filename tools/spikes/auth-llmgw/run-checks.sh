#!/usr/bin/env bash
# Runs every check in split-checks.json, and every apps/stellarc-auth/src/*-check.ts
# as auth-issuer-<name>, from the repository root. A check that
# needs PostgreSQL gets its own throwaway cluster, because each one creates the
# same gateway_runtime role. Needs bun, jq and PostgreSQL server binaries.
#   PG_BIN=/usr/lib/postgresql/16/bin tools/spikes/auth-llmgw/run-checks.sh [id ...]
# The id auth-issuer runs all of the auth-issuer-* ones.
set -uo pipefail
cd "$(dirname "$0")/../../.."
export PG_BIN=${PG_BIN:-/usr/lib/postgresql/16/bin}
PORT=${PG_PORT:-54329}
LIMIT=$(command -v timeout || command -v gtimeout || true)
root=
stop() {
	[ -n "$root" ] || return 0
	"$PG_BIN/pg_ctl" -D "$root/data" -m immediate stop >/dev/null 2>&1
	rm -rf "$root"
	root=
}
trap 'stop; rm -f "${out:-}"' EXIT

manifest() {
	jq -r '.checks[] | [.id, .path, .freshPostgresCluster, ([.minimumDeadlineSeconds // 0, 300] | max),
		((.environment // {}) | to_entries | map("\(.key)=\(.value)") | join(" "))] | @tsv' \
		tools/spikes/auth-llmgw/split-checks.json || return 1
	for path in "$AUTH"/*-check.ts; do
		id=${path##*/}
		printf 'auth-issuer-%s\t%s\ttrue\t300\t\n' "${id%-check.ts}" "$path"
	done
}
wanted() { # id, and the ids asked for
	local id=$1
	shift
	[ $# -eq 0 ] || [[ " $* " == *" $id "* ]] || [[ $id == auth-issuer-* && " $* " == *" auth-issuer "* ]]
}

# A check that would not run is a mistake, never a quiet pass.
AUTH=apps/stellarc-auth/src
stray=$({
	find apps/stellarc-auth -name node_modules -prune -o -iname '*check*.ts' -print
	grep -rl --include='*.ts' --exclude-dir=node_modules 'check-harness"' apps/stellarc-auth
} | sort -u | grep -vxF "$(printf '%s\n' "$AUTH"/*-check.ts "$AUTH/check-harness.ts")")
[ -z "$stray" ] || { echo "not run, name it $AUTH/<area>-check.ts: $stray"; exit 1; }
rows=$(manifest) || exit 1
for id in "$@"; do
	[ "$id" = auth-issuer ] || cut -f1 <<<"$rows" | grep -qxF -- "$id" || { echo "no such check: $id"; exit 1; }
done

passed=() failed=()
out=$(mktemp)
while IFS=$'\t' read -r id path fresh deadline vars; do
	wanted "$id" "$@" || continue
	echo "::group::$id ($path)"
	env=()
	if [ "$fresh" = true ]; then
		root=$(mktemp -d)
		printf 'owner-disposable' >"$root/pw"
		"$PG_BIN/initdb" -D "$root/data" -U owner -A scram-sha-256 --pwfile="$root/pw" -E UTF8 --no-locale --no-sync >/dev/null &&
			"$PG_BIN/pg_ctl" -D "$root/data" -l "$root/log" -o "-p $PORT -k $root -c listen_addresses=127.0.0.1" -w start >/dev/null ||
			{ cat "$root/log" 2>/dev/null; echo "::endgroup::"; failed+=("$id(postgres)"); stop; continue; }
		env+=("SPIKE_OWNER_DSN=postgres://owner:owner-disposable@127.0.0.1:$PORT/postgres"
			"SPIKE_RUNTIME_DSN=postgres://gateway_runtime:disposable-only@127.0.0.1:$PORT/postgres")
	fi
	# shellcheck disable=SC2086 # vars is a space-separated NAME=value list from the manifest
	env ${env[@]+"${env[@]}"} $vars ${LIMIT:+$LIMIT -k 10 $deadline} bun "$path" </dev/null >"$out"
	code=$?
	cat "$out"
	echo "::endgroup::"
	# A file that never ran the harness exits 0 without a single case.
	if [ $code -eq 0 ] && [[ $id == auth-issuer-* ]] && ! grep -q '^PASS ' "$out"; then code="0, no cases"; fi
	if [ "$code" = 0 ]; then passed+=("$id"); else failed+=("$id(exit $code)"); fi
	stop
done <<<"$rows"

echo "passed (${#passed[@]}): ${passed[*]:-none}"
echo "failed (${#failed[@]}): ${failed[*]:-none}"
[ ${#failed[@]} -eq 0 ] && [ ${#passed[@]} -gt 0 ]
