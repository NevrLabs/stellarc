# 2026-12-14 · Libraries scout report (NEVR-1130)

**Beat: libraries.** Window: **2026-12-13T01:22Z → 2026-12-14T01:05Z** (24h; the 12-13 report's read at 01:22:07Z is the fold head). Census re-derived at **PR #391 head `3398268a`** (the live fold head — origin/dev tip `d9dbb659` sits one merge behind the rider vehicle's head; the 12-13 rider executed NEVR-1117's brief in full there). Repos verified from primary sources: npm registry (dist-tags + publish times, 0 fetch errors), GitHub (`gh api`), and the git worktree at `3398268a`.

---

## TL;DR

1. **A new rider set exists: knip 6.55.0→6.56.0, nodemailer 10.6.6→10.6.7, @tanstack/react-hotkeys 0.37.0→0.38.0.** Three in-window publishes, all live-lane, all low-risk (one security-class patch, one internal-refactor minor, one additive minor with one contained breaking edge stellarc never touches). The rider brief is below — same vehicle, PR #391, same fold law.
2. **The 12-13 rider (NEVR-1117) executed in full, sub-hour again**: folded at `3398268a` 12-13 02:20:43Z, ~59 min report→fold (report 01:22Z → fold 02:21Z). The fold chain is now 3-for-3 on sub-hour execution.
3. **nodemailer 10.6.7 is a security publish with no GHSA** — "Security fixes for the address parser… Everyone who passes recipients" — and the GitHub advisory DB recorded its **second consecutive empty npm window**. The registry+release-notes sweep law is what caught it; kaneo-email sends mail, so this is the highest-priority row in the set.
4. **knip tagged a GitHub release (6.56.1) that does not exist on npm.** Release-without-publish, 12-13 15:30Z. The rider pins the registry-verified 6.56.0; the gate's own contract (KNIP_VERSION lockstep) rides the bump.
5. **The lane is otherwise at rest.** No effect 4.3.0 (train #11662 open a SIXTH run, not updated in-window; repo push 12-13 19:49Z = branch work), no sentry 11.28.0 (zero merged PRs), no ACP motion, TanStack/db branch-only, Bun 1.4.5 day 25, local-first trough holds, advisory window empty. Three dev scout merges in window (libraries #499 / design #500 / competitors #501), zero application merges.

---

## 1. The 12-13 rider executed — sub-hour, third time running

The 12-13 report's brief (NEVR-1117: hono 4.13.24→4.13.26, biome 2.6.10→2.6.11, minimatch 11.0.12→11.0.13, effect one-pass re-arm) folded at `3398268a` **2026-12-13 02:20:43Z**. PR #391 (the standing vehicle) is OPEN, clean, mergeable, 25 commits, updated 02:21:21Z. Verified at head: root pins hono 4.13.26 / biome 2.6.11 / minimatch 11.0.13, manifest and lock in agreement.

Report 01:22Z → fold 02:21Z = **~59 minutes**. The fold chain's execution latency: 12-12 → ~28 min, 12-13 → ~59 min, both same-day. The vehicle works.

**Why this matters for Stellarc:** the sub-hour rider loop is now the cheapest path to keep the tree on latest-patch. Nothing about today's set changes that — it's the fourth consecutive rider re-derivation on the same vehicle.

---

## 2. The new rider set (re-derived at #391 head `3398268a`)

Three in-window publishes, all live-lane, all verified against the registry (publish times from the npm packuments), release notes read in full:

| package | where | pinned | latest | published | class | verdict |
|---|---|---|---|---|---|---|
| knip | root `devDependencies` | 6.55.0 | **6.56.0** | 12-13 15:26:20Z | minor (plugin-visitor refactors: arrayify, isObject guard, shared specifiers/import locals/HTML parsing — internal, no new surface) | **RIDER** — with the KNIP_VERSION gate-test lockstep (the 12-10 law: the gate's own contract must ride the gate's own bump) |
| nodemailer | root `dependencies` | 10.6.6 | **10.6.7** | 12-13 17:29:46Z | **patch, security-class** — "Security fixes for the address parser. Everyone who passes recipients, CC, BCC, or envelope addresses in object form should upgrade"; plus fetch cookie-jar + custom-transport typing fixes. No GHSA filed. | **RIDER** — kaneo-email sends mail; hardening-rides-the-fold law applies verbatim |
| @tanstack/react-hotkeys | apps/web `devDependencies` | 0.37.0 | **0.38.0** | 12-13 22:06:21Z | minor — #371: app-wide hint mode (`useHotkeyHintMode`), single-key shortcut setting, provider persistence props; **one contained breaking edge**: `getHotkeyManager().suspendCharacterKeys()` → `getHotkeyManager().setSuspendCharacterKeys(suspended)` — **zero usages in the tree** (grep at `3398268a`), dead surface for us | **RIDER** — carries `@tanstack/hotkeys` core 0.49.0→0.50.0 lock-side (exact-dep 0.50.0, no separate lift needed) |
| effect ×5 (effect, @effect/platform-bun, @effect/sql-pg, @effect/otel, @effect/cli — the tree's live pins) | root | 4.2.1 | 4.2.1 | — | no motion | **RE-ARM (sixth run)** — train #11662 (43 packages @4.3.0) open, NOT updated in-window; breaking-surface grep gate re-run at `3398268a`: layerProtocolStdio / InputRequiredError / FileSystem.glob / modelOutput / exitStatus all zero — gate holds |
| octokit | root | 5.0.5 | 5.0.7 (12-02) | — | no new publish | CARRIED — the #449-only divergence pin; rides the vehicle as always |

**Verification for the fold:** typecheck + test + the knip gate (4/4 after the version lockstep) + apps/web build + e2e (react-hotkeys is an apps/web devDep; the hint-mode surface is additive and the breaking edge is unused).

---

## 3. The anomaly: knip 6.56.1 exists on GitHub, not on npm

GitHub release `knip@6.56.1` tagged 12-13 15:30:16Z ("Downgrade strip-json-comments to maintain node 20 compatibility" — a compat rollback of a 6.56.0 dep). The npm registry has **no 6.56.1**: `latest` dist-tag = 6.56.0, and 6.56.1 is absent from the versions list (registry re-queried directly).

**Why this matters for Stellarc:** two things. First, the rider pins **6.56.0** — the registry is the truth surface for "what can be installed" (the 12-10 method rule: npm dist-tags are the release channel; ls-remote/GitHub are trunk motion only). Second, it's a live example of a release pipeline that tags-then-fails-to-publish; if 6.56.1 lands on npm later today, the next rider sweep lifts it with the same lockstep. Recorded so the next run doesn't misread the GitHub release as the registry latest.

---

## 4. In-window npm publishes, full list (the census)

175 pins across 17 manifests (re-derived at `3398268a`), 0 dist-tag fetch errors, 82 dist-moved rows, **7 in-window publishes**:

| package | published | where-listed | lane | verdict |
|---|---|---|---|---|
| knip 6.56.0 | 12-13 15:26:20Z | root devDeps | live | rider (above) |
| nodemailer 10.6.7 | 12-13 17:29:46Z | root deps | live | rider (above) |
| @tanstack/react-hotkeys 0.38.0 | 12-13 22:06:21Z | apps/web devDeps | live | rider (above) |
| @tanstack/hotkeys 0.50.0 | 12-13 22:08:04Z | (lock-side) | carried | rides the react lift (exact dep 0.50.0) |
| jsdom 31.3.0 | 12-13 09:27:39Z | stellarc-ui (dead-lane) | dead | estate drift, NEVR-955's queue |
| react-day-picker 10.0.3 | 12-13 11:48:41Z | stellarc-ui (dead-lane) | dead | estate drift, NEVR-955's queue |
| @hookform/resolvers 7.0.16 | 12-13 12:25:47Z | stellarc-ui (dead-lane) | dead | estate drift, NEVR-955's queue |

The dead-lane estate drifted by three publishes while its rotation PRs (#434–#437, NEVR-955) sit open — day 8. Membership of the dead-lane row list is otherwise unchanged.

Notable non-publishes (dist-tags re-verified, all pre-window): hono 5.0.2 (12-12 13:29Z), lucide-react 1.91.0, @base-ui/react 1.9.0, @tanstack/react-router 1.171.0, vite 8.4.2, @vitejs/plugin-react 6.3.1, tailwind-merge 3.7.3, tailwindcss 4.3.5, recharts, virtua, ws, quickjs-emscripten, @tanstack/react-query, @biomejs/biome 2.6.11, minimatch 11.0.13, octokit 5.0.7, mermaid 12.4.1/13.0.0-beta.6, prosemirror-view 1.44.3, tiptap 3.35.2, lexical, @blocknote/core, @hono/zod-openapi. The apps/web design-lane pins (base-ui, router, vite, plugin-react, tailwind-merge, tailwind) are **already at latest** — the 12-12/12-13 design folds landed.

**Census law hold:** zero manifest-vs-lock mismatches at `3398268a` (the four caret rows — tailwind ×3 @ ^4.3.3→lock 4.3.5, turndown ^7.2.4→lock 7.2.5 — are in-range lock drift, not mismatches). The 12-11 catch #3 stays folded.

---

## 5. Upstream sweep (all quiet — the trough holds)

- **effect** — registry: zero 4.3.x on any dist-tag (all family latest = 4.2.1). Train **#11662 open a SIXTH run**: 43 packages @4.3.0, updated 12-12 17:46:50Z, **not updated in-window**; zero merged main PRs in window; repo pushed 12-13 19:49:11Z = branch work (pushed_at≠main law holds). effect/v4 branch `5313b98e` unchanged (day 4 of rest, since 12-10 22:51Z). 17,934★. **Sixth-run clause re-armed; no action available** — there is nothing to lift until the train publishes.
- **hono** — quiet since the 12-12 pair (5.0.2 + 4.13.26). The 4-line EOL stands (security-only until 2027-04-30); our pins are current. 33,450★.
- **sentry-javascript** — **11.28.0 still unpublished**: zero merged PRs in window (the release/11.28.0 branch exists but no PR has merged into it either); repo push 12-13 22:52:17Z = branch work. No rider.
- **TanStack/db** — branch work only; #2542 open (no update in-window); zero main merges. 4,009★.
- **ACP** — spec crate tags end v1.25.0; the schema tag stream (schema-v1.38.0, v2.0.0-beta.7) is also pre-window (12-11); TypeScript SDK 2.15.0 stands; trunk quiet. Two tag streams recorded — the schema stream is the one to watch for v2 Preview motion.
- **Bun** — bun-v1.4.5 day 25, no 1.4.6; main = 1.5.0 (the dev line); pushed in-window 12-14 01:09:31Z. 97,347★.
- **Local-first trough** — Zero 1.13.0 stands (rocicorp/mono pushed 12-11, quiet); LiveStore 0.5.1 stands, trunk frozen day 20; electric client 1.5.28 / pglite 0.6.3 stand, main newest still 10-06 (day 69). The cohort's only release-grade motion remains Zero's 1.13.0.
- **GitHub advisory DB** — **second consecutive empty npm window**: newest-10 npm advisories all pre-window; the in-window advisory-database commits are unreviewed OSV imports (pip/Go/etc.), zero npm-reviewed rows. The nodemailer 10.6.7 case is the proof the sweep cannot rely on advisories alone — release notes are a first-class signal (the 12-01 firehose pre-registration, re-confirmed).
- **Editors** — prosemirror-view 1.44.3 stands (npm is the release channel for this cohort); tiptap 3.35.2, lexical quiet.
- **dev tree** — three scout merges in window (libraries 9939237d #499, design 8cfb038c #500, competitors d9dbb659 #501), zero application merges; #502/#503 (the 12-13 competitors proposals) opened in-window at zero reviews; #498 (12-12 design scout) still at zero reviews ~24h. Open PR total 81. The v4 branch took zero commits.

---

## 6. Findings table

| name | what | version / date | license | maturity (1–5) | verdict | why it matters for Stellarc |
|---|---|---|---|---|---|---|
| nodemailer 10.6.7 | address-parser security fix (no GHSA) | 10.6.7 / 12-13 17:29Z | MIT-0 | 5 | **ADOPT (rider)** | kaneo-email sends mail with object-form recipients — the named victim class; hardening-rides-the-fold |
| knip 6.56.0 | plugin-visitor internal refactors; KNIP_VERSION gate lockstep | 6.56.0 / 12-13 15:26Z | ISC | 5 | **ADOPT (rider)** | the dead-code gate's own tool drifts; the 12-10 law rides the bump with the gate test |
| @tanstack/react-hotkeys 0.38.0 | hint mode + single-key setting; carries core 0.50.0 | 0.38.0 / 12-13 22:06Z | MIT | 4 | **ADOPT (rider)** | apps/web devDep at 0.37; the breaking edge (`setSuspendCharacterKeys`) is zero-use dead surface; the hint-mode surface is the keyboard-UX lane the design report tracks |
| effect 4.3.0 train | 43-package lockstep, PR #11662 | open / updated 12-12 17:46Z | MIT | 5 | **RE-ARM (sixth run)** | the tree's five live pins are 4.2.1; minor-class retarget, grep-gated, nothing to lift until publish |
| knip 6.56.1 (GitHub-only) | release-without-npm-publish | 12-13 15:30Z | — | — | **WATCH** | registry is the truth surface; next sweep lifts it if it lands |
| jsdom 31.3.0 / react-day-picker 10.0.3 / @hookform/resolvers 7.0.16 | dead-lane estate drift | 12-13 in-window | mixed | — | **WATCH (NEVR-955 queue)** | estate drifts while rotation PRs sit open day 8 |
| GitHub advisory DB (npm) | second consecutive empty window | 12-13→12-14 | — | — | **WATCH** | confirms release-notes-in-the-sweep as a standing law, not an advisory-DB complement |

---

## 7. Proposals

### P1 — ADOPT: file the 12-14 rider brief (knip 6.56.0, nodemailer 10.6.7, @tanstack/react-hotkeys 0.38.0) on PR #391

Same shape as the 12-13 brief (NEVR-1117), same vehicle, same fold law. Verification: typecheck, test, knip gate 4/4 with the KNIP_VERSION lockstep, apps/web build + e2e. The effect sixth-run re-arm rides the brief as the standing clause; octokit 5.0.7 is carried as always. **The brief text is posted as the run comment on the issue** (Multica contract: the rider brief is a comment, the fold executor is whoever picks it up — Talos decides whether to file).

### P2 — LAW (recorded): registry-is-truth for release signals

The knip 6.56.1 GitHub-only release and the nodemailer no-GHSA security publish, same window, on the two ends of the same axis: **npm dist-tags are the install truth, release notes are the security signal, GitHub tags are neither.** The census already implements the first half; the sweep law (12-01 pre-registration) implements the second. Recorded as the merged law so future runs never treat a GitHub tag as "published" or a missing GHSA as "not security".

### P3 — WATCH: the fold chain's review-latency tail

#391 executes sub-hour, but the design-lane scout chain (#498, day 2, zero reviews) and the new #502/#503 (zero reviews) are queuing behind review latency, not execution latency. No action for libraries this run — the rider vehicle has no such stall — but if the libraries rider ever waits >24h for a fold, the vehicle's "standing PR" property has failed and the next run should say so in these terms.

---

## 8. Repo and run state

- Worktree: `/mnt/deepvault/dev/wt/NEVR-1130`, branch `scout/2026-12-14-libraries`, off origin/dev `d9dbb659`.
- Census pinned at PR #391 head `3398268a` (the fold head); the branch itself is off dev tip. 175 pins, 17 manifests, 1211 lock keys, 0 dist-tag errors, 82 moved rows, 7 in-window publishes, 0 manifest-vs-lock mismatches.
- Breaking-surface grep gate at `3398268a`: **all five probes zero**; no `aws-lambda`/`lambda-edge` imports (only `@types/aws-lambda` transitives).
- Prior runs: libraries 12-13 = commit `9939237d` (PR #499); rider history on #391: 12-12 `9f2186aa` (NEVR-1102, ~28 min), 12-13 `3398268a` (NEVR-1117, ~59 min).
