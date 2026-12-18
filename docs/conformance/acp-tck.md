# acp-tck: ACP conformance baseline for the agent adapter seam (TRIAL — never a gate)

Status: **trial, recorded, never a gate** (NEVR-1198, 2026-12-18). The ACP org's
Test Compatibility Kit (`agentclientprotocol/acp-tck`) is self-declared
experimental — its own README: "requirements, CLI options, the JSON report
format, and verdicts may change without notice, and a result from this TCK is
not an official statement of ACP conformance." Nothing here blocks a merge,
nothing in CI depends on it, and no manifest carries it. It exists because
ADR 0011's BYO-agent runtime makes the ACP adapter seam load-bearing, and this
is the first oracle for exactly the surfaces a third-party agent can break.

## What was graded, and why this target

The TCK launches an **agent implementation** — the ACP *server* side — as a
stdio subprocess and drives it through initialize, session lifecycle, prompt
turns, cancellation, error handling, and transport hygiene. Stellarc's seam
has two halves, and only one of them is an agent:

- `apps/stellarc-node/src/runner.ts` is the ACP **client**. It spawns the
  harness as a stdio child, calls `initialize` / `session/new` /
  `session/set_config_option` / `session/prompt`, listens for
  `session/update` and `session/request_permission`, and notifies
  `session/cancel`.
- `tests/fixtures/fake-acp-agent.ts` is the in-repo **agent** (`acp.agent()`
  app over stdio) — the reference every runner test drives, and therefore the
  repo's model of what a third-party BYO agent looks like on the wire.

**Chosen target: the reference agent directly** (`bun
tests/fixtures/fake-acp-agent.ts`). It is the only in-repo agent
implementation, it is the protocol model the seam's entire test suite
validates against, and grading it grades the seam's in-repo protocol
reference. The alternative — a thin ACP-server wrapper around the runner —
was rejected: the runner is the *client* half of the seam, so a wrapper would
mostly grade trial-authored wrapper code, and the issue's PR law for this
trial is docs + report + invocation script only.

What this means for reading the results: FAIL rows are gaps in the *fixture's*
fidelity as an agent, not defects in runner code — but each one is also a
surface where the fixture under-models the real agents the runner must
tolerate, and those are recorded as seam weak spots below.

## Invocation (reproducible)

Everything is captured by `tools/acp-tck.sh`; the checked-in
`acp-tck-report-v1.json` is the kit's verbatim output.

- **Kit:** `acp-tck` **v0.6.0** — `git+https://github.com/agentclientprotocol/acp-tck@v0.6.0`
  (tag commit `9ac481c8f418`), tck_version `0.6.0`, schema revision
  `6cfd016aa671d049c7ae35a0354f09b68168050c`.
- **Protocol version: 1 (the default).** v2 is the unstable draft schema and is
  deliberately **not** opted into for this baseline.
- **Exact invocation** (run from the repo root; needs `uv`, which fetches
  Python 3.14 itself, and `bun` on PATH):

```bash
uvx --from git+https://github.com/agentclientprotocol/acp-tck@v0.6.0 acp-tck \
	--cancel-prompt "hang" \
	--report-json docs/conformance/acp-tck-report-v1.json \
	-- bun tests/fixtures/fake-acp-agent.ts
```

`--cancel-prompt "hang"` is the one deliberate option: the fake agent's
`hang` verb parks the turn until `session/cancel` lands, so the cancellation
requirements are exercised instead of skipped. Kit exit code was `1`
(NOT CONFORMANT — informational only, never a gate).

- **Environment:** stellarc `effect/v4` @ `b37d114d`;
  `@agentclientprotocol/sdk` **2.12.0** (root pin — the fixture and the runner
  both import it); uv 0.11.32 (CPython 3.14.0, uv-fetched); bun 1.4.5.
- **Run:** 183 tests — 63 passed, 7 failed, 113 skipped — in 152 s. The kit
  launches a **fresh agent process per test**, so one fixture crash cannot
  cascade.

## Verdict

**NOT CONFORMANT** — but the tier shape is what matters, and it is strong:

| Tier | PASS | FAIL | SKIPPED | NOT_TESTED |
|---|---|---|---|---|
| MANDATORY | 40 | 0 | 1 | 0 |
| CAPABILITY | 1 | 1 | 65 | 0 |
| ADVISORY | 14 | 5 | 34 | 0 |
| INFORMATIONAL | 4 | 0 | 1 | 0 |

Zero MANDATORY failures and zero NOT_TESTED. The verdict is flipped by a
single CAPABILITY row (ACP-CONFIG-002) — an advertised capability that must
work — plus ADVISORY rows that never affect the verdict anyway. Not
`blocked_by_auth`, not `blocked_by_version_mismatch`.

Every MANDATORY surface the runner actually drives passes: `initialize` and
version negotiation (ACP-INIT-001..003), `session/new` (ACP-SESSION-001..003),
`session/prompt` turns (ACP-PROMPT-001..004), `session/cancel`
(ACP-CANCEL-001/002, genuinely exercised via the hang verb), the
client-capability negatives (ACP-CLIENTCAP-001..011 — the agent may never send
what the runner-as-client didn't advertise), JSON-RPC/transport hygiene
(ACP-JSONRPC-001..006, ACP-TRANSPORT-001/002, ACP-SCHEMA-001), and the
authenticate/error-code rows the runner's failure taxonomy leans on.

## Judgment of the fail rows

One line each, as the trial requires (real defect / doesn't-apply-because /
needs-exercise-later):

| Requirement | Tier | Judgment |
|---|---|---|
| ACP-CONFIG-002 | CAPABILITY | Real fixture defect, no seam impact: `session/set_config_option` returns `configOptions: []` instead of the complete list. The runner calls it (model selection) but ignores the response body, so nothing downstream breaks. **This row alone flips the verdict to NOT CONFORMANT.** |
| ACP-ERROR-003 | ADVISORY | Real fixture defect: `session/prompt` for a never-created session answers `end_turn` instead of `-32002` with `data.sessionId`. The runner never prompts an unknown session — but the fixture's lenience means fixture-based runner tests cannot catch session-misrouting regressions that a real agent (which would `-32002`) would surface. |
| ACP-ERROR-004 | ADVISORY | Same class: `session/set_config_option` on an unknown session succeeds instead of `-32002`. |
| ACP-ERROR-007 | ADVISORY | Same class (2 tests): `session/set_config_option` accepts a `_tck`-prefixed unknown `configId` and an unoffered select value instead of `-32602`. The runner only ever sends the advertised id and a chosen model value. |
| ACP-INIT-004 | ADVISORY | Cosmetic fixture gap: the `initialize` response carries no `agentInfo` (name/version). The runner ignores `agentInfo`. |
| ACP-SESSION-004 | ADVISORY | Needs-exercise-later: the agent must launch and connect the stdio MCP servers handed to `session/new`. The fixture *captures* them but only launches them on its `mcp-env` verb, never during a normal turn. This surface is real for the seam — the runner passes `mcpServers` in and relies on the harness launching them (ADR 0011) — and it is unmodelled by the fixture today. |

## Never-exercised rows

| Requirement | Tier | Judgment |
|---|---|---|
| ACP-JSONRPC-007 | MANDATORY | `$/cancel_request` for an in-flight `session/prompt`: the fixture (and the SDK 2.12 agent app under it) does not honor it, so no response arrives within `--timeout` and the row skips — the kit itself notes "the agent may not support it, which is allowed". The runner sends `session/cancel`, never `$/cancel_request` (ACP-CANCEL-001/002 pass). Needs-exercise-later: only exercisable by teaching the fixture to honor `$/cancel_request`. This is the sole non-passing MANDATORY row. |
| ACP-PERM-001 | ADVISORY | Permission requirements never ran: the fixture only requests permission on its verb prompts (`tool`, `perm-park`, `chain`), which the TCK's prompts never trigger. Needs-exercise-later — permission parking is the seam's most intricate runner machinery (NEVR-198/NEVR-212) and this run says nothing about it. |
| ACP-PERM-002 | ADVISORY | Same cause as ACP-PERM-001: no `session/request_permission` was sent during the probed turns. |

## Seam weak spots (the trial's findings)

1. **The MANDATORY core the runner lives on is clean.** 40/40 exercised
   MANDATORY rows pass; the 41st (`$/cancel_request`) is a method the runner
   never sends. For an experimental nine-star kit, that is a strong first
   grade of the adapter seam.
2. **The reference agent is protocol-shallow.** 71 rows don't apply because
   the fixture advertises no matching capability (`modes`, `session/list`,
   `loadSession`, cursors/rewind, prompt suggestions, quota, `auth/logout`,
   `systemPrompt`, `session/archive`, `session/fork`, …) and 18 more because
   it exposes no subagent child. Every one is a surface where a real BYO
   agent can differ from the fixture — the runner has never been driven
   against an agent that exercises them.
3. **The runner's two most intricate paths are ungraded by this run:**
   permission parking (ACP-PERM rows skipped — see above) and MCP-server
   delegation (ACP-SESSION-004 fails because the fixture never connects the
   servers it is handed).
4. **The fixture's error-code lenience masks a class of runner bugs.** Because
   the fixture accepts unknown sessions and unknown config ids (ACP-ERROR-003/
   004/007), a runner regression that misroutes a session or sends a stale
   config id would pass every fixture-based test while failing against any
   real agent.

## Baseline and the regression law

- **The baseline** is the verdict table below plus the verbatim kit output in
  [`acp-tck-report-v1.json`](./acp-tck-report-v1.json). Kit v0.6.0, protocol
  v1, captured 2026-12-18 against `effect/v4` @ `b37d114d`.
- **The pinned requirement set** is every requirement recorded `PASS` in this
  baseline (59 rows). A later run where a pinned row regresses to `FAIL`
  **files an issue** — nothing auto-fails, no gate goes red on the kit, no
  build ever blocks. The issue names the row, the delta, and the invocation.
- **Re-baselining:** the kit is experimental and its requirement set, CLI, and
  report format may change. Track the kit's releases; on a breaking release,
  re-run `tools/acp-tck.sh`, diff the verdict table, and replace the JSON
  artifact + this doc's table in one PR with the delta called out.
- **Never a pin:** the kit is invoked via `uvx --from git+…@<tag>` and appears
  in no manifest — the scout law holds. `TCK_VERSION` in the script is the
  only place a version is written down, and it is not a dependency.

## Standing re-run

**Yes — earn it.** The run is cheap (uvx, ~2.5 minutes, zero dependencies,
zero manifest surface), it exercises exactly the MANDATORY surfaces the seam
lives on, and the baseline is now pinned so regressions are detectable. The
right cadence is **not per-PR** (never a gate while the kit is experimental)
but a **standing re-run at libraries-scout time**: the next scout re-reads the
`acp-tck` row, re-runs on kit releases, and files issues on pinned-row
regressions or re-baselines on breaking releases. The two needs-exercise-later
clusters (permission rows, MCP connect) are the highest-value fixture work if
the trial graduates.

## Appendix: per-requirement baseline (protocol v1, kit v0.6.0)

TCK statuses map to the trial's vocabulary as: `PASS` → pass, `FAIL` → fail,
`SKIPPED` → doesn't-apply (capability not advertised, no subagent, …) or
never-exercised (see judgments above), `NOT_TESTED` → never-exercised (none in
this run). The raw JSON carries per-test messages, transcripts, and stderr for
every row.

| Requirement | Tier | Verdict | Note |
|---|---|---|---|
| ACP-ADDDIRS-001 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-ARCHIVE-001 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-ARCHIVE-002 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-ARCHIVE-003 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-ARCHIVE-004 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-ARCHIVE-005 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-ARCHIVE-006 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-AUTH-001 | ADVISORY | PASS | — |
| ACP-AUTH-002 | MANDATORY | PASS | — |
| ACP-AUTH-003 | CAPABILITY | SKIPPED | n/a — no --tck-auth-method given; cannot exercise the authenticate flow') |
| ACP-AUTH-004 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-AUTH-005 | ADVISORY | PASS | — |
| ACP-AUTH-006 | MANDATORY | PASS | — |
| ACP-AUTH-007 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-AUTH-008 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-AUTH-009 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-AUTH-010 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-AUTH-011 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-AUTH-012 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-CANCEL-001 | MANDATORY | PASS | — |
| ACP-CANCEL-002 | MANDATORY | PASS | — |
| ACP-CLIENTCAP-001 | MANDATORY | PASS | — |
| ACP-CLIENTCAP-002 | MANDATORY | PASS | — |
| ACP-CLIENTCAP-003 | MANDATORY | PASS | — |
| ACP-CLIENTCAP-004 | MANDATORY | PASS | — |
| ACP-CLIENTCAP-005 | MANDATORY | PASS | — |
| ACP-CLIENTCAP-006 | MANDATORY | PASS | — |
| ACP-CLIENTCAP-007 | MANDATORY | PASS | — |
| ACP-CLIENTCAP-008 | MANDATORY | PASS | — |
| ACP-CLIENTCAP-009 | MANDATORY | PASS | — |
| ACP-CLIENTCAP-010 | MANDATORY | PASS | — |
| ACP-CLIENTCAP-011 | MANDATORY | PASS | — |
| ACP-CLOSE-001 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-CLOSE-002 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-CLOSE-003 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-CONFIG-001 | CAPABILITY | PASS | — |
| ACP-CONFIG-002 | CAPABILITY | FAIL | fail — `set_config_option` returns an incomplete list (judgment above) |
| ACP-CONFIG-003 | MANDATORY | PASS | — |
| ACP-CURSOR-001 | MANDATORY | PASS | — |
| ACP-CURSOR-002 | MANDATORY | PASS | — |
| ACP-CURSOR-003 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-CURSOR-004 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-DELETE-001 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-DELETE-002 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-DELETE-003 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-ERROR-001 | ADVISORY | PASS | — |
| ACP-ERROR-002 | ADVISORY | PASS | — |
| ACP-ERROR-003 | ADVISORY | FAIL | fail — unknown-session `session/prompt` not `-32002` (judgment above) |
| ACP-ERROR-004 | ADVISORY | FAIL | fail — unknown-session `set_config_option` not `-32002` (judgment above) |
| ACP-ERROR-005 | ADVISORY | PASS | — |
| ACP-ERROR-006 | ADVISORY | PASS | — |
| ACP-ERROR-007 | ADVISORY | FAIL | fail — unknown configId / unoffered value not `-32602` (judgment above) |
| ACP-ERROR-008 | ADVISORY | PASS | — |
| ACP-EXT-001 | MANDATORY | PASS | — |
| ACP-EXT-002 | ADVISORY | PASS | — |
| ACP-FORK-001 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-FORK-002 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-FORK-003 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-FORK-004 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-FORK-005 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-FORK-006 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-FORK-007 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-INFO-INVALIDREQ-001 | INFORMATIONAL | PASS | — |
| ACP-INFO-PARSE-001 | INFORMATIONAL | PASS | — |
| ACP-INIT-001 | MANDATORY | PASS | — |
| ACP-INIT-002 | MANDATORY | PASS | — |
| ACP-INIT-003 | MANDATORY | PASS | — |
| ACP-INIT-004 | ADVISORY | FAIL | fail — `initialize` response omits `agentInfo` (judgment above) |
| ACP-JSONRPC-001 | MANDATORY | PASS | — |
| ACP-JSONRPC-002 | MANDATORY | PASS | — |
| ACP-JSONRPC-003 | MANDATORY | PASS | — |
| ACP-JSONRPC-004 | ADVISORY | PASS | — |
| ACP-JSONRPC-005 | ADVISORY | PASS | — |
| ACP-JSONRPC-006 | MANDATORY | PASS | — |
| ACP-JSONRPC-007 | MANDATORY | SKIPPED | never exercised — `$/cancel_request` unhandled (judgment above) |
| ACP-LIST-001 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-LIST-002 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-LIST-003 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-LIST-004 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-LIST-005 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-LOAD-001 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-LOAD-002 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-LOAD-003 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-META-001 | ADVISORY | PASS | — |
| ACP-META-002 | ADVISORY | SKIPPED | n/a — no trace-context `_meta` |
| ACP-MODES-001 | CAPABILITY | SKIPPED | n/a — no `modes` in `session/new` |
| ACP-MODES-002 | CAPABILITY | SKIPPED | n/a — no `modes` in `session/new` |
| ACP-OPTIONS-001 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-OPTIONS-002 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-OPTIONS-003 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-OPTIONS-004 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-OPTIONS-005 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-OPTIONS-006 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-OPTIONS-007 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-OPTIONS-008 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-OPTIONS-009 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-OPTIONS-010 | INFORMATIONAL | SKIPPED | n/a — capability not advertised |
| ACP-OPTIONS-011 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-OPTIONS-012 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-OPTIONS-013 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-PERM-001 | ADVISORY | SKIPPED | never exercised — fixture never requested permission (judgment above) |
| ACP-PERM-002 | ADVISORY | SKIPPED | never exercised — fixture never requested permission (judgment above) |
| ACP-PLAN-002 | ADVISORY | PASS | — |
| ACP-PLAN-003 | MANDATORY | PASS | — |
| ACP-PLAN-004 | MANDATORY | PASS | — |
| ACP-PROMPT-001 | MANDATORY | PASS | — |
| ACP-PROMPT-002 | MANDATORY | PASS | — |
| ACP-PROMPT-003 | MANDATORY | PASS | — |
| ACP-PROMPT-004 | MANDATORY | PASS | — |
| ACP-PROMPTCAP-001 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-PROMPTCAP-002 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-PROMPTCAP-003 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-QUOTA-001 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-QUOTA-003 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-RESUME-001 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-RESUME-002 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-REWIND-001 | CAPABILITY | SKIPPED | n/a — no rewind-capable cursor |
| ACP-REWIND-002 | CAPABILITY | SKIPPED | n/a — no rewind-capable cursor |
| ACP-REWIND-003 | CAPABILITY | SKIPPED | n/a — no rewind-capable cursor |
| ACP-REWIND-004 | CAPABILITY | SKIPPED | n/a — no rewind-capable cursor |
| ACP-SCHEMA-001 | MANDATORY | PASS | — |
| ACP-SCHEMA-002 | ADVISORY | PASS | — |
| ACP-SESSION-001 | MANDATORY | PASS | — |
| ACP-SESSION-002 | MANDATORY | PASS | — |
| ACP-SESSION-003 | MANDATORY | PASS | — |
| ACP-SESSION-004 | ADVISORY | FAIL | fail — stdio MCP server never connected (judgment above) |
| ACP-SESSION-006 | ADVISORY | PASS | — |
| ACP-SHUTDOWN-001 | INFORMATIONAL | PASS | — |
| ACP-STATUS-001 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-STDERR-001 | INFORMATIONAL | PASS | — |
| ACP-SUBAGENT-001 | CAPABILITY | SKIPPED | n/a — no subagent child |
| ACP-SUBAGENT-002 | CAPABILITY | SKIPPED | n/a — fixture never emits it |
| ACP-SUBAGENT-003 | CAPABILITY | SKIPPED | n/a — no subagent child |
| ACP-SUBAGENT-004 | CAPABILITY | SKIPPED | n/a — no subagent child |
| ACP-SUBAGENT-005 | CAPABILITY | SKIPPED | n/a — no subagent child |
| ACP-SUBAGENT-006 | CAPABILITY | SKIPPED | n/a — no subagent child |
| ACP-SUBAGENT-007 | CAPABILITY | SKIPPED | n/a — fixture never emits it |
| ACP-SUBAGENT-008 | CAPABILITY | SKIPPED | n/a — fixture never emits it |
| ACP-SUBAGENT-009 | CAPABILITY | SKIPPED | n/a — no two linked `session_message` views both carried a reference') |
| ACP-SUBAGENT-011 | ADVISORY | SKIPPED | n/a — no subagent child |
| ACP-SUBAGENT-012 | ADVISORY | SKIPPED | n/a — no subagent child |
| ACP-SUBAGENT-013 | ADVISORY | SKIPPED | n/a — fixture never emits it |
| ACP-SUBAGENT-014 | ADVISORY | SKIPPED | n/a — no subagent child |
| ACP-SUBAGENT-015 | CAPABILITY | SKIPPED | n/a — no subagent child |
| ACP-SUBAGENT-016 | CAPABILITY | SKIPPED | n/a — no subagent child |
| ACP-SUBAGENT-017 | CAPABILITY | SKIPPED | n/a — no subagent child |
| ACP-SUBAGENT-018 | ADVISORY | SKIPPED | n/a — no subagent child |
| ACP-SUBAGENT-019 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-SUBAGENT-020 | ADVISORY | SKIPPED | n/a — no subagent child |
| ACP-SUGGEST-001 | MANDATORY | PASS | — |
| ACP-SUGGEST-002 | MANDATORY | PASS | — |
| ACP-SUGGEST-003 | CAPABILITY | SKIPPED | n/a — fixture never sends suggestions |
| ACP-SUGGEST-004 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-SYSPROMPT-001 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-SYSPROMPT-002 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-SYSPROMPT-003 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-SYSPROMPT-004 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-TITLE-001 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-TITLE-002 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-TITLE-003 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-TITLE-004 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-TITLE-005 | CAPABILITY | SKIPPED | n/a — capability not advertised |
| ACP-TITLE-006 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-TITLE-007 | ADVISORY | SKIPPED | n/a — capability not advertised |
| ACP-TRANSPORT-001 | MANDATORY | PASS | — |
| ACP-TRANSPORT-002 | MANDATORY | PASS | — |
