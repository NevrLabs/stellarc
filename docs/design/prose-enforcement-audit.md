# Prose enforcement audit — the enforce-or-irreducible sweep

Sweep: NEVR-1068 (Multica), one PR to `effect/v4` at `e328c95c`.
Method imported from Multica MUL-10838 (#12315, family #10595 / #10682), as
proposed by the 2026-12-09 competitors scout report (on `dev`, `255b5941`) and
adopted by triage. The meta-law it completes:

> **Agent-facing prose is either enforced by a check or irreducible — a rule
> that restates code is a defect.**

Every rule-shaped statement in the sweep's surfaces was inventoried and
classified:

- **(a) mechanically enforceable** — a check now owns the rule.
- **(b) irreducible invariant** — the prose stays, marked as such.
- **(c) restatement of code or stale reference** — deleted or repaired.

No app code, schema, protocol, CI workflow, or dependency was touched; the
diff is prose plus four new gate tests. The contract laws are byte-identical
(verified: `git diff --stat docs/design/agent-view-contracts.md
docs/design/agent-view-lifecycle-contracts.md docs/design/scope-rows.md
docs/adrs/` is empty).

## Surfaces inventoried

| Surface | Files | Disposition |
|---|---|---|
| `README.md` | 1 | pruned + repaired |
| `docs/adrs/` | 20 | law — untouched; links verified |
| `docs/design/*.md` | 5 + this doc | laws untouched; `DESIGN_SYSTEM.md` citation block repaired |
| `docs/effect-v4/**` (incl. `ai-docs/`) | 37 | vendored Effect guidance; 48 broken links repaired |
| `.forge/` spec/review/blocker prose | 70 | classified per artifact (below) |
| `DESIGN.md` (root) | 1 | the in-tree reference for the pattern — gate-owned, not a target |
| root protocol debris (`.forge-*.md`) | 2 | deleted |

Out of scope by the brief: `docs/scout/` (dated records, byte-identical),
everything else under `docs/` (charter, roadmap, plans, spikes, evidence,
research — not named by the sweep), and the law texts themselves.

## Checks added — each named after its rule

All four live in the existing `tests/bun` gate family (CI: the `bun test`
step of the `foundation` lane), each with a green baseline on this tree and a
seeded catch-behaviour control that proves it can fail:

| Check | Rule it owns | Was |
|---|---|---|
| `tests/bun/prose-links-gate.test.ts` | every relative link and repo-root-relative citation in agent-facing prose resolves | 48 broken links in `docs/effect-v4` + 2 broken README ADR citations + a false "as shipped" block in `DESIGN_SYSTEM.md` |
| `tests/bun/readme-doctrine-index-gate.test.ts` | the README doctrine index names every ADR, and only real ADRs | index stopped at ADR 0010; 0011/0012/0014/0015/0016/0018 invisible |
| `tests/bun/readme-app-inventory-gate.test.ts` | the apps the README claims match `apps/` exactly | "Three deployables, nothing else yet" over nine app trees |
| `tests/bun/forge-root-debris-gate.test.ts` | forge protocol files never land in the main checkout root | `.forge-blocker.md` + `.forge-deps-added.md` debris at the root |

Rules found already owned by existing checks (recorded, not re-implemented):

| Rule | Owning check |
|---|---|
| `DESIGN.md` is the token spec and diffs on change | `design-doc-lint` CI lane + `tests/bun/design-doc-gate.test.ts` |
| never hardcode a hex — every colour a token (`DESIGN_SYSTEM.md`, `apps/web/src/styles/app.css`) | `shadcn/no-raw-colors` in `apps/web/.oxlintrc.json` (`ui-design-contracts` lane) |
| UI typecheck debt only shrinks | `ui-typecheck-budget` lane + `tests/bun/ui-typecheck-budget-gate.test.ts` |
| apps/web carries no dead exports | `ui-knip` lane + `tests/bun/web-knip-gate.test.ts` |
| every route declares a scope root | `scope-audit` lane + `tests/bun/scope-audit-gate.test.ts` |
| the frozen fork surface does not move | `bun run e2e:screens` (strict screenshot comparison, `apps/stellarc-ui/e2e/frozen.spec.ts`) |
| `bun run lint`/`typecheck`/`test`/`build` are the gates | the `foundation` CI lane itself — the README's line is a pointer, not a second rule |

## Rule inventory — classification calls

### README.md

| Rule / statement | Class | Call |
|---|---|---|
| "STL-14 implementation evidence" — 15 continuation logs for PR #28 (merged 2026-09-11 as `cef9c5f`) | (c) | **deleted** (~22.4 KB). The record lives in PR #28, `.forge/STL-14.json`, and git history. |
| "Three deployables, nothing else yet" table | (c) | **repaired** to the real nine app trees + `desktop/`; now owned by the app-inventory gate. |
| Doctrine list stops at ADR 0010 | (c) | **repaired** — full filenames for all 20 ADRs; owned by the doctrine-index gate. |
| "Agents" roster (`cx/gpt-6-astra`, Paseo, "dispatched via Paseo") | (c) | **deleted** — restated the retired forge roster and contradicted the operator ruling recorded in `.forge/config.json` ("NO cx/* models for subagents", 2026-09-09). The roster stays authoritative in `.forge/config.json`. |
| Pixel freeze as a global working rule | (c) | **repaired/scoped** — ADR 0014 dropped the freeze for the new UI; the freeze is now scoped to `apps/stellarc-ui`, where `e2e:screens` already enforces it. |
| Setup + Gates lines | (b) | kept as pointers (PG15 binaries, `PG_BIN`, the gate lane) — they restate `tests/helpers/postgres.ts` and `.github/workflows/ci.yml` only as a short-form index; CI is the enforcing check. |
| One ticket → one PR; tickets in the system of record | (b) | kept, re-aimed at the Multica project (per `docs/ROADMAP.md`); the retired forge lane's state stays under `.forge/`. |
| TDD with negative controls | (b) | kept — process law, enforced by review, not mechanically. |
| Every mutation appends to the event log; direct SQL writes are doctrine-illegal (D12) | (b) | kept — charter law; a full package-boundary check is deliberately out of this sweep's minimal scope. |
| Verify the shipped artefact (bundle hash, real keyboard, measured DOM) | (b) | kept — partially owned by the existing Playwright lanes. |
| "This branch is a full reset; `main` is v1" | (b) | kept — repo topology fact. |
| New "Agent-facing prose" section | (a) | the meta-law itself, pointing here and at the gates. |

### docs/adrs/ — decision records (law)

All 20 ADRs are class (b) and byte-untouched. The two rule-shaped protocols
they carry are owned elsewhere: the forge protocol's file-placement law is now
enforced by `tests/bun/forge-root-debris-gate.test.ts`, and the workflow gates
by the `foundation` CI lane. All cross-references resolve (locked by the
prose-links gate).

### docs/design/

| Doc | Class | Call |
|---|---|---|
| `agent-view-contracts.md`, `agent-view-lifecycle-contracts.md`, `scope-roots.md` | (b) | contract law — byte-identical, untouched. |
| `DESIGN_SYSTEM.md` — "Where the system lives (as shipped)" block | (c) | **repaired**: the block cited the v1 `ui/src/**` tree (the `b9a1b0e` redesign on `main`) as if it shipped here; it now names the real shipped surface (`DESIGN.md`, `apps/web/src/styles/app.css`, `docs/design/shell/`) and marks the `ui/src/...` citations below as the v1 record. |
| `DESIGN_SYSTEM.md` — "never hardcode a hex" rule | (a) | already owned by `shadcn/no-raw-colors`; the doc now says so. |
| `DESIGN_SYSTEM.md` — token tables, personality, do/don't gallery | (b) | the design target — kept. |
| `VISION.md` | (b) | design-target prose, no enforceable statements — kept. |
| `prose-enforcement-audit.md` | — | this document. |

### docs/effect-v4/

Vendored Effect v4 guidance (`EFFECT-AGENTS.md`, `MIGRATION.md`, the topic
guides, `ai-docs/`) — class (b) library law for implementers; the repo's
`docs/effect-v4/EFFECT-AGENTS.md` is the mandated entry point for agents
writing Effect code. The citation rot was the defect:

| Defect | Class | Repair |
|---|---|---|
| 35 links to `./ai-docs/src/**` (no `src/` exists) in `EFFECT-AGENTS.md` | (c) | **repaired** to `./ai-docs/**`; locked by the prose-links gate. |
| 13 links to `./migration/**` (flat directory here) in `MIGRATION.md` | (c) | **repaired** to `./`; locked by the prose-links gate. |

### .forge/ — per-artifact calls

| Artifact | Class | Call |
|---|---|---|
| `config.json`, `wave-map.json`, `driver.log` | (b) | **kept** — the retired driver's config/state (dormant since 2026-09-18; `docs/ROADMAP.md` records Multica as the system of record). Deleting them would corrupt a re-arm. |
| `STL-*.json` (all 16) | (b) | **kept** — driver state; the non-merged records (STL-15…30, parked by ADR 0011/0012) are the only machine-readable proof those lanes are unfinished. |
| `STL-14.spec.md`, `STL-14.review-29/30.md`, `STL-14.answer-2.md`, `STL-14.blocker-c3.md` | (c) | **deleted** — prose of a merged ticket (PR #28, `cef9c5f`); 229,930 bytes. |
| `STL-31.spec.md`, `STL-31.review-1/2/4.md` | (c) | **deleted** — merged ticket; 42,026 bytes. |
| spec/review prose of STL-15…STL-30 | (b) | **kept** — tickets the state cannot prove merged; load-bearing for any resume. |
| `ui-typecheck-budget.json` | (a) | already gate-owned (`ui-typecheck-budget` lane). |
| root `.forge-blocker.md` | (c) | **deleted** — STL-18 cycle-1 spec-gap record; every named gap (STL-16 `board`, STL-15 authz, migrations) landed long since. Also protocol-misplaced: `tools/forge/forge.py` directs these to worktree roots, not the main checkout — now enforced by the root-debris gate. |
| root `.forge-deps-added.md` | (c) | **deleted** — a "None this cycle" no-op record, same misplacement. |

### DESIGN.md (root)

Class (a) already — the `design-doc-lint` lane + `tests/bun/design-doc-gate.test.ts`
own it (byte-stable proof of the pattern, per the scout report). Not a target.

## Counts — before / after

| Surface | Before (bytes) | After (bytes) | Δ |
|---|---:|---:|---:|
| `README.md` | 26,241 | 6,352 | −19,889 (−75.8%) |
| `.forge/` merged-ticket prose (9 files) | 271,956 | 0 (deleted) | −271,956 |
| root protocol debris (2 files) | 5,194 | 0 (deleted) | −5,194 |
| `docs/design/DESIGN_SYSTEM.md` | 79,552 | 79,645 | +93 (citation block repaired) |
| `docs/effect-v4/EFFECT-AGENTS.md` | 17,955 | 17,815 | −140 (35 links repaired) |
| `docs/effect-v4/MIGRATION.md` | 3,289 | 3,159 | −130 (13 links repaired) |
| **Prose pruned total** | | | **−297,039** |

Rules classified: 29 rule-shaped statements across the surfaces — 8 became
check-owned (4 new gates, 4 recorded as already-owned), 15 stayed irreducible
law, 6 were pruned or repaired as restatements/stale references. Broken
citations repaired: 50 markdown links + the `ui/src/**` "as shipped" block +
the stale README sections. Byte-identical after the sweep:
`docs/scout/**`, the three contract laws, all ADRs, `DESIGN.md`, every
`.forge/STL-*.json`, `tools/forge/**`.
