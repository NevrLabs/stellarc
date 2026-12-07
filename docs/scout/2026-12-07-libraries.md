# Scout — libraries — 2026-12-07

Window: 2026-12-06 ~01:30Z → 2026-12-07 ~03:25Z. Method: web_search dead on this profile (9router) — every claim verified against primary sources: npm registry (dist-tags + publish times), GitHub API (repos, releases, PRs, advisory DB), and the three tree locks parsed with a bun.lock reader — dev `332076a1`, effect/v4 `92718f9d` (S3 #421 merged 12-06 10:37Z), #391 head `e2db58c4` (NEVR-1002 rider, pushed 12-06 14:00Z, MERGEABLE/UNSTABLE, one merge behind base).

## The one fact that matters

**effect@4.2.1 shipped 12-06 19:50Z — 5h50m after PR #391's last push.** The #11315 release train merged at 18:50:18Z as a **PATCH re-scope, not the 4.3.0 minor the 12-06 read carried**: two pre-merge commits re-scoped the changesets ("patch changesets" 18:40:59Z, "@effect/dprint minor" 18:42:04Z), and the family released 4.2.1 lockstep — **43 package releases**, dist-tags verified across effect / platform-bun / platform-node / platform-browser / platform-deno / sql-pg / opentelemetry / vitest / docgen / the ai-* adapters. The 12-06 window saw **92 merged PRs** land in the repo (its biggest single day — the ui-heavy release train) and `@effect/dprint@0.1.0` ship as a new family member.

**The one-pass law fires at merge:** #391 stages 4.2.0 ×5 → retarget to 4.2.1 in the same rebase-then-refresh pass, never two rounds. Patch class = zero-risk retarget.

## Findings

| # | Name | What | Version / date | License | Maturity | Verdict | Why it matters for Stellarc |
|---|---|---|---|---|---|---|---|
| 1 | effect 4.2.1 | Patch-class family release; 43 package releases; 92 merged PRs in the 12-06 window | 4.2.1, 12-06 19:50Z | MIT | 5 | **ADOPT** | #391's staged lockstep (4.2.0 ×5) retargets to 4.2.1 at merge — NEVR-928's one-pass law; patch class means no review-surface change |
| 2 | @effect/dprint | NEW family member: dprint plugin stacking fluent method chains + grouping imports ahead of dprint-plugin-typescript (#11532) | 0.1.0, 12-06 19:50Z | MIT | 3 | WATCH | Estate formats with biome 2.6.9 + oxlint; official effect-style formatting is a style-decision input, never a silent dep |
| 3 | glob | Dual-line release evening: 14.0.8 (v14-legacy tag) + 15.0.1/15.0.2 — 15.0.0 major shipped 11-30 | 14.0.8 / 15.0.2, 12-06 21:42–22:25Z | ISC | 5 | ADOPT rider (14.0.8) / WATCH (15) | #391 stages 14.0.7 → 14.0.8 rider; 15.x is a major the estate never takes silently |
| 4 | GitHub advisory DB | **ZERO new npm advisories published in window** — newest DB row still the 12-05 00:16Z tar HIGH; first silent window in the run series | swept 12-07 ~02:00Z, 8,275 rows paged | n/a | n/a | WATCH | Quartet closure rides #391 with no new in-range rows; #402 CLOSED superseded 12-06 01:53Z — NEVR-991's one-vehicle ruling EXECUTED |
| 5 | NEVR-955 dompurify | Promoted: four PRs open, issue in_review since 12-06 03:15Z — #434 T02 gate amendment (v4), #435 3.4.16→3.5.1 (v4), #436/#437 dev pair; v4 PRs MERGEABLE | in_review | n/a | 4 | ADOPT (executing) | The HIGH (GHSA-hrxw) + MEDIUM (GHSA-qm7q) pair closes on its own vehicle — must NOT fold into #391 |
| 6 | jose | Minor release | 6.3.0, 12-05 09:42Z | MIT | 5 | ADOPT rider | #391 stages 6.2.19; carried from the 12-06 read, still unfolded |
| 7 | valibot family | 1.6.0 minor + @valibot/to-json-schema 1.8.1 patch | 12-04 06:57Z / 07:05Z | MIT | 5 | ADOPT rider | 3 days unfolded — the 12-05 refresh missed the pair; both rows on #391 |
| 8 | knip | 6.51.1 (12-04) → 6.52.0 (12-05) → 6.53.0 (12-06 16:01Z) | 6.53.0 | MIT | 4 | ADOPT rider | Gate lockstep: the web-knip-gate KNIP_VERSION row rides the bump |
| 9 | @tanstack/react-router + react-start | apps/web pair | 1.171.0 / 1.170.1, 12-05 18:59Z | MIT | 5 | ADOPT rider | #391 stages 1.170.46 / 1.170.0 |
| 10 | @agentclientprotocol/sdk | 2.12.1 patch (spec v1.22.0 stands, tags re-read); the org now runs an actively-maintained REGISTRY repo (agents directory, ~daily update commits) | 2.12.1, 11-30 | MIT | 4 | ADOPT rider / WATCH (registry) | #391 stages 2.12.0; the registry is the compatibility reference for ADR 0011's BYO-agent lane |
| 11 | @aws-sdk/client-s3 | One version behind | 3.1185.0, 12-04 19:46Z | Apache-2.0 | 5 | ADOPT rider | #391 stages 3.1184.0 (the NEVR-928 advisory-flagged rotated row) |
| 12 | Bun | 1.4.5 day 18 — repo pushed 12-07 03:12:27Z, no tag; ci.yml drift (1.4.4/1.4.0 vs packageManager 1.4.5) stands | 1.4.5, 11-19 | MIT | 5 | WATCH | No release pressure; drift rows unchanged |
| 13 | @tanstack/db | rc.1.7 stands; ZERO merged PRs in window (search-verified) | rc.1.7 | MIT | 4 | TRIAL (unchanged) | The db trio rides #391 (rc.1.5→rc.1.7) |
| 14 | effect/ui burst | Reading-position family at the ROUTER level: #11638 BrowserRouter scroll-position restore on reload, #11639 web-font clamped retry, #11623 VirtualList come-back-to-same-place-inside-an-item, #11559 followEnd snap-back, #11557 Select listbox identity; plus #11326 FiberDiagnostics, #11561 MCP 2026-07-28 input pauses in McpTest, #11563 strict JSON-RPC 2.0 mode, #11479/#11450 URL security (javascript:/vbscript: blocked, protocol-relative open redirects) | merged 12-06 | MIT | 4 | TRIAL (feeds NEVR-943) | Third vendor datapoint for the §A/E-lane reading-position laws — effect now ships it in its own router; FiberDiagnostics is the observability shape for our fiber-heavy gateway |
| 15 | TypeScript | 7.0.2 stable stands; no 7.1.1 stable at read | 7.0.2 | Apache-2.0 | 5 | no action | Lock resolves 7.0.2 — no drift |

Non-findings re-verified current at #391 head: ws 8.23.1, cross-spawn 7.1.2, minimatch 11.0.10, better-auth 1.7.29, @sentry ×7 11.23.0, zod 4.6.7, react 19.3.1, @tanstack/db trio rc.1.7, react-hotkeys 0.33.0 (NEVR-1002 landed), hono 4.13.23, drizzle 0.45.4, @electric-sql/client 1.5.28, biome 2.6.9, @opentelemetry/api 1.10.0, quickjs-emscripten-core 0.32.0, lucide-react 1.88.0 (apps/web; the legacy stellarc-ui lane's 1.53.0 is dead-lane), mermaid 12.1.0 (12.4.1 + 13.0.0-beta.5 stand — NEVR-800 wait line).

## The merge-time rider set — the 12-07 re-derivation at #391 head `e2db58c4`

| Pin | Staged | Latest | Class | Judgment |
|---|---|---|---|---|
| effect + platform-bun + sql-pg + opentelemetry (+ platform-node-shared) | 4.2.0 ×5 | **4.2.1** (12-06 19:50Z) | patch lockstep, 43 releases | **THE retarget — one-pass law** |
| jose | 6.2.19 | 6.3.0 (12-05) | minor | rider |
| valibot + @valibot/to-json-schema | 1.5.0 / 1.8.0 | 1.6.0 / 1.8.1 (12-04) | minor + patch | rider pair |
| knip (+ KNIP_VERSION gate row) | 6.50.0 | 6.53.0 (12-06 16:01Z) | minor | rider, gate lockstep |
| glob | 14.0.7 | 14.0.8 (12-06 21:42Z) | patch (v14-legacy) | rider; 15.x HELD (major) |
| @agentclientprotocol/sdk | 2.12.0 | 2.12.1 (11-30) | patch | rider |
| @tanstack/react-router (apps/web) | 1.170.46 | 1.171.0 (12-05) | minor | rider |
| @tanstack/react-start (apps/web) | 1.170.0 | 1.170.1 (12-05) | patch | rider |
| @aws-sdk/client-s3 family | 3.1184.0 | 3.1185.0 (12-04) | patch | rider |
| transitive lifts (lock regen) | react-query 5.104.1 / react-virtual 3.14.13 / virtual-core 3.17.11 | 5.108.6 / 3.14.32 / 3.19.17 | in-range | lift with the regen |

**Not riders:** dompurify 3.5.1 (NEVR-955's own four-PR vehicle — do not fold); tiptap 3.31.4→3.35.1 (estate-rotation input, 4 minors, the ruby-text security fix line); mermaid (NEVR-800 wait); glob 15 / typescript 7.1.1-rc / @effect/dprint (major / pre-release / new package — WATCH).

## Proposals

### P1 — ADOPT: the 4.2.1 retarget rider on #391 (ready-to-file brief below)

The one-pass law's cleanest firing yet: a patch-class family release landed inside #391's review window, 5h50m after its last push. The brief re-derives the full rider set at merge so the fold lands current, not stale-on-arrival — the exact failure mode NEVR-928 was written to stop (the 12-02 refresh re-staled within 18h).

### P2 — Record correction: the train was a patch re-scope

The 12-06 INDEX/armed-load rows carry "#11315 = the 4.3.0 train." It merged as 4.2.1 after two pre-merge re-scope commits (18:40:59Z patch changesets, 18:42:04Z dprint minor). Corrected this run in INDEX.md; the armed-load row now records the retarget, and @effect/dprint is tracked as its own WATCH row rather than folded into the train story.

### P3 — Fold the 12-06 effect/ui burst into the standing evaluations

Three feeds: (a) NEVR-943's effect/ui evaluation re-bases to 4.2.1 and gains the reading-position family as vendor-side acceptance evidence (#11638/#11639/#11623/#11559/#11557 — the §A/E-lane laws now have a third vendor shipping them, at the router level); (b) FiberDiagnostics (#11326) is the observability shape for our fiber-heavy gateway — worth a line in the trial findings; (c) MCP 2026-07-28 input pauses (#11561, surfaced in McpTest) is a new MCP spec revision on our kaneo/src/mcp seam — watch, no action until the MCP SDK line moves.
