#!/usr/bin/env bash
# NEVR-1198 — acp-tck TRIAL invocation. NEVER a gate.
#
# Runs the ACP org's Test Compatibility Kit (experimental; agentclientprotocol/
# acp-tck) against the in-repo reference agent, tests/fixtures/fake-acp-agent.ts,
# and writes the JSON report under docs/conformance/.
#
# Laws (see docs/conformance/acp-tck.md):
#   - No manifest dependency, no pin: the kit is invoked via uvx at a recorded
#     tag so runs are reproducible. Requires uv (it fetches Python 3.14 itself)
#     and bun on PATH.
#   - Verdicts are recorded, never gated: this script is NOT wired into CI and
#     must never become a required check while the kit is experimental.
#   - A was-pass -> fail regression on the pinned requirement set files an
#     issue; nothing here auto-fails a build.
#
# Exit code mirrors the kit's (0 = conformant, 1 = not, 2 = usage) —
# informational only.
set -euo pipefail

TCK_VERSION="${TCK_VERSION:-v0.6.0}"
REPORT="${1:-docs/conformance/acp-tck-report-v1.json}"

cd "$(dirname "$0")/.."

# v1 protocol by DEFAULT (v2 is the unstable schema and is deliberately NOT
# opted into for the baseline). --cancel-prompt "hang": the fake agent's hang
# verb parks the turn until session/cancel lands, so the cancellation
# requirements are exercised instead of skipped.
uvx --from "git+https://github.com/agentclientprotocol/acp-tck@${TCK_VERSION}" acp-tck \
	--cancel-prompt "hang" \
	--report-json "$REPORT" \
	-- bun tests/fixtures/fake-acp-agent.ts
