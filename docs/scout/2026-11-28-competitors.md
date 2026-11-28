# Scout — Competitors, 2026-11-28

Beat: **competitors**. Delta window: 2026-11-27 20:06 UTC → 2026-11-28 21:03 UTC
(~25h — competitors last ran 11-27). Every claim verified against the GitHub API
(`gh api` — repo metadata, release tags, window-precise `merged:>=` PR searches per
repo, full PR bodies for the load-bearing numbers) or a fetched changelog source
(Linear and Cursor rendered in a real browser — curl now gets JS shells; Devin via
the newly discovered `docs.devin.ai/release-notes/overview.md` markdown route +
`rss.xml`; Copilot via github.blog label feeds — note the feed route moved,
`/changelog/feed.xml` now 404s, live routes are `/changelog/feed/` and
`/changelog/label/copilot/feed/`). `web_search`/`web_extract` are dead on this
profile (9router backend, no registered provider) — primary-source reads above
carry the run. Context: Stellarc = self-hostable, inert control plane (v2 charter)
+ BYO-agent runtime over ACP; `docs/steal-reject-matrix.md` and `docs/v2-charter.md`
are the standing filters. Dev HEAD this run: `e901cc68` (NEVR-850 #379); effect/v4
head `7f8b37ae` (NEVR-866 #381 — effect 4.1.7 lockstep fold); all Stellarc gaps
re-verified at both heads.

## The one-line read

**Paseo merged 52 PRs in one window without tagging a release — and the burst lands
on four of our open seams at once: an unattended permission prompt that parks
forever (#11179 — the exact shape our runner parks today), a Stop that never
settles a harness which ignores `session/cancel` (#11152 — our kill ladder is
unreachable until the turn resolves), daemon-owned tunnel providers for exposing
local services at public URLs (#11036 — the outbound half of yesterday's
remote-node preview brief), and ACP form elicitations rendered as native question
cards (#11135).** v0.18.1 (11-27 18:06Z) stands; pushed 11-28 20:42Z; 26,121★
(+160). The window's other mover shipped exactly one PR: **Multica #11724
(MUL-10310, body-verified, +1,374/−57, merged 11-28 17:06Z)** —
`ACCESS_ALLOWED_EMAILS`, an operator account-access allowlist that gates sign-in
AND every API credential class for a self-hosted instance, fails closed on config
typos, and evicts live sessions mid-flight — the operator-side access law our
self-hostable control plane has zero surface for (grep-verified at both heads).
Paseo detail worth stealing verbatim: #11179 auto-denies unexpected permission
prompts in unattended Hub-dispatched runs **and their delegated descendants**
(walking parentage across live agents and persisted storage) "before entering
pendingPermissions, raising permission attention, or dispatching
permission_requested to interactive clients" — because "no person is watching an
unattended Hub execution," the tool call "blocks indefinitely until Hub kills the
run for idle timeout." #11152 (live QA numbers in the body): a harness that ignores
`session/cancel` stayed alive with its foreground turn open and every later message
failed with "A foreground turn is already active" — fix = 10s settlement grace,
coalesced interrupts, SIGTERM→SIGKILL retirement, transparent reload via
`session/load` for resumable providers (hung resumable child escalated in
12,052ms, next prompt reloaded a fresh PID; zero surviving child PIDs after
shutdown). #11143 closes three child-process leaks (duplicate spawn on concurrent
resume; a pre-init cancel that permanently blocks idle reaping; unbounded headless
metadata generation pinning a ~250MB CLI process). Plus #11145 (reconnect
workspace-update storms: mobile ANR for tens of seconds, RPCs at the 60s timeout,
reconnects stalled 50–318s, 200 store commits where 1 belonged), #11169
(`activeTurnBehavior: "queue"` without spoofing `sourceAgentId`), #10924 (a
deferred turn with open background tools stays open past an interim reply), #11137
(image attachments via the binary `file.upload.request` RPC instead of
base64-in-JSON), #8070 (native touches and typing count as presence), #11186
(model-selection redesign: per-provider curation, cross-provider search). **Devin
shipped a November 27 entry** (RSS pubDate 11-28 03:12Z — in window): a group share
can open Bot-to-Bot messaging, Bots' nightly memory refinement now uses rules
written for Bot memory instead of personal-memory ones, machine config labels
(macos-*/linux-*/windows-*) are offered as their own platforms, session workspace
tabs got equal dynamic widths, model availability and security profiles became
searchable settings lists, secret references are highlighted in the personal MCP
form. **OpenHands** quiet (4 window PRs: one dated maintenance map #20127, three
dependabot chores; v1.46.0 stands). Linear quiet day 16 (browser-rendered, newest
still Nov 12), Cursor quiet day 23 (browser-rendered, newest still Nov 6), Copilot
quiet (newest 11-25 on both the label feed and the general changelog), Plane 0
merged PRs (refrozen day 3, pushed_at unchanged from the 11-27 read), Huly frozen
day 24, Factory frozen day 8 (probe trio re-verified).
→ Proposal 1: **unattended-run permission resolution** (Paseo #11179 is the
precedent; our park path is verified at runner.ts:476 and the `needs_permission`
lease semantics hold the harness open indefinitely). Proposal 2: **cancel
settlement + teardown escalation** (Paseo #11152 + #11143; our kill ladder at
runner.ts:755-756 is unreachable while a hung turn pins the drive race — verified).
Proposal 3: **the self-hosted access allowlist** (Multica #11724; our admission
seam `approved(subject)` exists at core-auth, but no operator-managed list and no
post-admission credential gate — grep-verified zero).

## Findings

| Name | What shipped (verified) | Version / date | License | Maturity (1–5) | Verdict | Why it matters for Stellarc |
|---|---|---|---|---|---|---|
| **Paseo** | **v0.18.1 (11-27 18:06Z) stands — no new tag; 52 merged PRs in window (window-precise search, 11-27 23:12Z → 11-28 20:42Z); pushed 11-28T20:42:41Z; 26,121★ (+160).** **#11179 (body-verified, +659/−6): auto-deny unexpected permission prompts in unattended Hub runs.** Problem, verbatim: "Unattended Hub-dispatched runs — and delegated subagents they spawn through Paseo MCP — can still hit unexpected tool permission prompts even in bypassPermissions mode (for example, Claude Code prompting on wildcard deletes such as `rm -rf ./*`). Because no person is watching an unattended Hub execution, the tool call blocks indefinitely until Hub kills the run for idle timeout." Fix: `unattended-permission-policy.ts` identifies agents belonging to a Hub-dispatched execution (`owner.kind === "daemon"`) or any delegated descendant (walking `paseo.parent-agent-id` across live agents AND persisted storage); unexpected permission requests are denied immediately through `respondToPermission` "before entering pendingPermissions, raising permission attention, or dispatching permission_requested to interactive clients or parent finish-subscriptions", with a non-interrupting deny carrying actionable guidance; `respondToPermission` clears the resolved request ID from `pendingPermissions` after `refreshSessionState` so stale pending entries never resurface; interactive user agents, interactive user-spawned subagents, and detached subagents unchanged. Tests: root Hub agent, direct + nested subagent including closed-root fallback, interactive user root + child unchanged; integration: Hub root + MCP-spawned subagent auto-deny with zero `agent_permission_request` events while an interactive user agent on the same daemon pauses for human approval. **#11152 (body-verified, +1,401/−71, with live QA numbers): wait for cancel settlement and retire hung ACP subprocesses.** Stop resolved `interrupt()` immediately after sending `session/cancel`; a subprocess that ignores the notification (or stalls) kept its foreground turn open — every later message failed with "A foreground turn is already active" until manual reload. Fix: cancel pending permissions, send `session/cancel` without letting a stalled stdin write block the deadline, wait up to 10s (`interruptGraceMs`) for the in-flight `session/prompt` turn to settle — responsive subprocesses settle immediately without being killed; overlapping interrupts coalesce onto one in-flight interrupt/retirement emitting terminal turn events once; past the grace, SIGTERM (2s) → SIGKILL plus terminals/stdio cleanup, with late callbacks guarded so no duplicate `turn_failed` races the cancellation; resumable providers (`loadSession`/`session/resume`) transition idle and transparently reload a fresh PID on the next prompt; non-resumable providers retire with a clear error ("unresponsive process was stopped; the provider does not support session resume"); `INTERRUPT_SESSION_TIMEOUT_MS` raised 2s→15s while post-interrupt settlement stays 2s for non-ACP rescue paths. Live QA: responsive child settled in 47ms and survived; hung resumable escalated in 12,052ms and the next prompt reloaded a fresh PID via `session/load`; hung non-resumable escalated in 10,028ms with the clear error; zero surviving child PIDs after daemon shutdown. **#11143 (body-verified, +801/−49): three child-process leaks** — (1) duplicate `claude` processes on concurrent resume (`ensureQuery` race: overlapping callers each spawn, `onChildProcess` overwrites `this.childProcess`, closing kills only the latest — the earlier process and its stdio MCP children orphaned forever); (2) a pre-init cancel permanently blocks idle collection (`turnSeen = true` with `inventoryState "unknown"` → `canStopRuntime()` false forever → the `claude` process and its MCP servers never reaped); (3) unbounded headless metadata generation (internal agents have no UI to answer prompts; `manager.runAgent()` awaited without timeout → a ~250MB provider CLI pinned until daemon restart). **#11036 (body-verified, +3,905/−19): plugins expose local HTTP services at public URLs through tunnel providers** — `server.registerTunnelProvider()` with `status()` and `open(target, {report, signal})`; the daemon's `TunnelManager` owns each exposure and its lifecycle (closed when the plugin stops, reloads, is disabled, crashes, or the daemon shuts down); RPCs `tunnel.providers.list`, `tunnel.exposures.list` (with `observe`), `tunnel.exposure.open/close` + `tunnel.exposure.changed`; `tunnel.manage` required for open/close, `daemon.read` or `tunnel.manage` for reads; gated on `server_info.features.tunnelProviders`; two built-ins — `cloudflared-tunnel` (quick tunnels) and `tailscale-funnel` (one exposure per Funnel port, `tailscale funnel` in the foreground so tailscaled drops the Funnel when the exposure closes; a port is not touched unless `tailscale funnel status` confirms it free); both start without a binary or credentials and report availability through `status()`, both launch with `shell: false` so a missing CLI reads "not installed" on Windows too; the shared base for later MCP-server and workspace-service exposure; no named Cloudflare tunnels yet (dashboard routing breaks per-target URLs). **#11135 (body-verified, +2,181/−8): ACP form elicitations as native question cards** — the shared plugin ACP client now advertises `clientCapabilities: { elicitation: { form: {} } }` and maps incoming `elicitation/create` (`mode: "form"`) onto the existing question-card contract (`session.permission` kind `"question"`); tool permissions and form elicitations share ONE unified pending map so deferred turns, mode-switch guards, turn end, interrupt, close, and process-failure cleanup stay consistent; guards require an active turn, matching sessionId, mode form; url-mode/out-of-turn/mismatched declines are clean (never hang or throw); never auto-accepted in `autoAcceptMode`; invalid elicitation responses return decline so bad input never triggers `session.runtime_failed`; numeric fields declined upfront rather than risking silent corruption. **#11145 (body-verified, +1,653/−167): workspace update storms on reconnect** — reconnecting after backgrounding froze mobile for tens of seconds / ANR, desktop RPCs hit the 60s message timeout, reconnects stalled 50–318s; three compounding causes: sequenced subscriptions seeded the wrong baseline (snapshot mode compared freshly built untagged descriptors — always different; changes mode payload holds only entries past the client's cursor — baseline seeded empty even though the client holds everything, so the first Git snapshot re-emits every workspace sharing a checkout), reconnects past the 90s warm Git grace queue behind cold refresh bursts (concurrency 4), and unbounded `workspace_update` bursts head-of-line block interactive RPCs (200 frames ahead of any reply) while the client commits 200 separate store merges + 400 checkpoint writes instead of 1; fix = seed baselines from the client's post-response state, a bounded 2,000-entry retained-snapshot LRU with stale-while-revalidate, coalesced latest-wins bursts drained one frame at a time without holding the flush lock (single-workspace causal updates emit immediately), and client deltas batched once per animation frame with authoritative boundaries flushing first. **#11169 (body-verified, +580/−49): `activeTurnBehavior: "queue"` without `sourceAgentId`** — plugins and human UI surfaces previously had to interrupt (cancelling in-flight tool calls) or spoof agent provenance (wrapping user messages in `<paseo-system kind="agent-message">`); now non-agent queued prompts deliver FIFO behind the active turn with immediate acknowledgement (`deliveryStatus: "queued"`), never wrapped in agent envelopes, idle targets start immediately (skipping the 2s agent coalescing window), and older daemons are probed via `features.nonAgentMessageQueue` before anything hits the wire. **#10924 (body-verified, +292/−22): a deferred turn with open background tools stays open past an interim reply** — `settled_with_open_tools` was treated as settled the moment the final background tool completed, closing the turn on the 500ms timer while the agent's follow-up wakeup (TTFB seconds to 30+ seconds) was still coming, so `paseo wait` returned the stale interim status and orphaned the live follow-up work; fix resets the reply state when a qualifying tool completes, keeping the quiet window at 120s. **Also:** #11137 (image attachments via the binary `file.upload.request` RPC — FileBegin/128KiB FileChunk/FileEnd with `realpath` containment and a 50MiB cap — instead of base64-in-JSON that broke relay frame caps and overflowed OkHttp's 16MiB outbound queue closing the socket with code 1001; older daemons keep working because Zod strips only the unknown optional `role` field), #8070 (native touches and typing count as presence — a client visible and focused on an agent stays present while the user touches or types, with an honest what-counts table: modal-overlay touches, wheel-only scrolls, streaming output excluded), #11186 (model-selection redesign — per-provider `shownModels` curation overlaid at publish time, `legacy` flags, a two-pane rail-and-list picker with cross-provider search, folded Older-models groups, composer focus restored), #11073 (act on files from chat links, file tabs, and a filterable Files tree — one shared file-actions boundary: Reveal in Files, Reveal in file manager, Open in default app, Download, Copy absolute/relative path), #11146 (Android terminal typing/Backspace/CJK-Latin IME/hardware Enter), #11147 (closing terminals on Windows ends their programs), #11138 (React #185 update loops in the web chat virtualizer), #11166 (workspace metadata updates via MCP and plugin snapshots), #11143's headless bound (above), #11243 (existing-agent schedules in CLI listings on request), #11159/#11160 (Pi/OMP thinking blocks kept intact during live streaming; Claude progress without repeating blocks), #11175 (a delegated agent's turn ends reported as compact tool calls until it settles). | v0.18.1 2026-11-27 (stands; 52 window PRs) | source-available (steal-matrix: AGPL-class — ideas only, never vendor code), 26,121★ | 5 | **ADOPT (3 briefs' precedent: unattended permission resolution, cancel settlement/teardown, tunnel-lane fold)** | The 52-PR burst is the densest one-vendor day in the beat's history and its two headline fixes are the exact defects our runner carries today (verified): the park path and the unreachable kill ladder. Both become briefs this run. |
| **Multica** | **v0.13.0 (11-25) stands — no new tag; ONE merged PR in window; pushed 11-28T17:06:36Z; 58,272★ (+75).** **#11724 (MUL-10310, body-verified, +1,374/−57, merged 11-28T17:06Z): restrict sign-in and API access to listed accounts.** Problem, verbatim: "A self-hosted instance can limit who creates an account (`ALLOWED_EMAILS`, `ALLOWED_EMAIL_DOMAINS`) and who creates workspaces, but it cannot limit who uses the instance at all. Signup allowlists do not apply to existing accounts, a pending invitation bypasses them, and nothing restricts API calls once a user is signed in." Shipped: `ACCESS_ALLOWED_EMAILS` — comma-separated, case-insensitive, each entry an exact address or a whole domain (`*@example.com`); empty = nothing changes. Sign-in (verification-code and Google) refuses non-matching emails before a code is sent or an account created; the HTTP auth middleware, the daemon auth middleware, and WebSocket auth return 403 for non-matching accounts — covering session JWTs, PATs, task tokens, cloud PATs, and daemon tokens bound to an owner, applying to existing accounts and invited users too; other credentials carry only a user ID so the email is looked up once and cached for the process life; the Connected Apps gateway and plugin callback tokens authenticate outside the API middleware and check the list themselves (the gateway checks the run's originator; a callback acting for a member checks that member); denials carry `code: access_not_allowed`, web and desktop end the session on it **at boot and mid-session**, and the login page says the account is not allowed instead of retrying `/api/me` behind a loading screen; a cookie-authenticated WebSocket handshake answers 403; an entry that is not a bare address or `*@` + valid DNS name **stops the server from starting** "so a typo cannot silently leave the instance open or lock everyone out"; wired into `.env.example`, `docker-compose.selfhost.yml`, and the Helm chart, documented in the self-hosting guides and every locale. The alternatives section records why `ALLOWED_EMAILS` was not reused: it would lock out existing deployments that use it only for signup. | v0.13.0 2026-11-25 (stands) | source-available w/ strings (ideas only), 58,272★ | 5 | **ADOPT (access-allowlist brief)** | Stellarc is the self-hostable inert control plane — the "who may use this instance at all" law is unfilled: `ALLOWED_EMAILS`/`allowedEmails`/`access_allowed` grep to zero at both heads, while the admission seam already exists (`gatewayAuth`'s `approved(subject)` callback, core-auth/src/auth.ts) as per-gateway code rather than an operator-managed list. Proposal 3 files it. |
| **Devin (Cognition)** | **One new changelog entry (November 27, 2026; RSS pubDate 2026-11-28 03:12:04Z — in window; parsed in full from the machine-readable route).** Sessions & Workspace: session workspace tabs take equal dynamic widths that grow and shrink to fill the bar, close X moved to the right over a fading label; the command palette reaches the All Bots page. Apps: the Apps page lays out ordered grid buckets (Pinned, Popular, Your apps, In org, All apps). Bots: the sidebar gains a Compact view plus Pinned and Your bots sections; **a group share can enable Bot-to-Bot messaging for the Bots in that group**; **Bots' nightly memory refinement now uses rules written for Bot memory instead of the personal-memory ones** (bot memory and personal memory are separate rulebooks). Devin Review: PRs Devin opens use the session starter's configured Review language. Enterprise & Settings: model availability and security profiles redesigned as **searchable settings lists**; a Cmd+K command lets org admins rerun onboarding; Standard machine configurations appear as the Auto option; **each macos-*/linux-*/windows-* machine config label is offered as its own platform on session menus** (honest capability surfaces). Integrations & MCPs: secret references highlighted in the personal MCP form, including saved secrets whose names contain hyphens. **Source-route note (recorded for future runs):** `devin.ai/changelog` is an HTML shell for curl; the machine-readable sources are `docs.devin.ai/release-notes/overview.md` (Accept: text/markdown) and `docs.devin.ai/release-notes/overview/rss.xml` (12 items with pubDates); `devin.ai/release-notes/overview.md` itself 404s — the HTML comment's path is relative to docs.devin.ai. | changelog 2026-11-27 (newest; pubDate 11-28 03:12Z) | proprietary | 5 | **WATCH (law source — Bots lane)** | Bot-to-Bot via group share extends the agent-as-principal row (bot-to-bot as a shareable capability, gated by the share); the Bot-memory rulebook split is the identity/memory line executing (a principal's memory rules differ from a user's); machine-config labels as platforms is capability honesty at the session menu. |
| **OpenHands** | **v1.46.0 (11-25) stands — no new tag; 4 merged PRs in window: #20127 docs(verify-openhands): map maintenance 2026-11-27 (merged 08:57Z — the dated maintenance map, second consecutive daily map; the #20096 discipline from 11-27's report continues) plus three dependabot chores (#20136 posthog-js 1.453.0→1.453.2, #20137 lucide-react 1.76.0→1.77.0, #20135 tanstack group ×2); pushed 11-28T20:46:43Z; 94,497★ (+38).** | v1.46.0 2026-11-25 (stands) | MIT, 94,497★ | 5 | **WATCH (maintenance-honesty row)** | A quiet day, but the daily dated maintenance map is itself the signal — the repo publishes its verification surface's maintenance state on a cadence. Fold-line only. |
| **Plane** | **v1.5.1 (11-25) stands — 0 merged PRs in window (search-verified); pushed_at 11-27T09:36:15Z unchanged from the 11-27 read (that push was branch work before this window); 63,318★ (+37). Refrozen day 3.** | v1.5.1 2026-11-25 (stands) | AGPL-3.0, 63,318★ | 4 | **WATCH (sweep concluded; refrozen)** | Nothing to re-litigate; the v1.5.0+v1.5.1 authz sweep vehicle stays resolved. |
| **GitHub Copilot** | **Quiet — no entry in window.** Feed route MOVED: `github.blog/changelog/feed.xml` now 404s; the live feeds are `/changelog/feed/` and `/changelog/label/copilot/feed/` (both re-fetched with pubDates). Newest Copilot entry still "Copilot code review billing will default to the organization" (11-25 22:18Z); the general changelog's newest is also 11-25 (More predictable notifications on GitHub.com) — nothing 11-26 onward. | changelog 2026-11-25 (newest) | proprietary | 5 | **WATCH (tracker-lane entrant)** | Nothing new; the billing-default and issue-statuses rows stand. |
| **Linear** | **Quiet day 16** — changelog re-rendered in a real browser (curl now returns a JS shell; the browser render carries the full entry text); newest entry still **November 12** (BYOK + the agent-transcript honesty five). | changelog 2026-11-12 (newest) | proprietary | 5 | **WATCH (pattern → BYOK + honesty lines)** | Nothing new; carried rows stand. |
| **Cursor** | **Quiet day 23** — changelog re-rendered in a real browser; newest entry still **2026-11-06** (Voice Chat with Agents). | changelog 2026-11-06 (newest) | proprietary | 5 | **WATCH** | Nothing new; the voice pre-registration stands. |
| **Huly** | **Twenty-fourth consecutive quiet day** — pushed_at still frozen at 11-09T14:14Z; 28,218★ (+3). | platform trunk 2026-11-09 | EPL-2.0, 28,218★ | 3 | **REJECT (stands)** | No agent story; nothing to re-litigate. |
| **Factory (Droids)** | **Frozen day 8** — probe trio re-verified: npm `@factory-ai/droid` still Not found (registry re-probed); default branch last commit 11-20T07:55:13Z (commits API re-read); `docs/changelog` still ends 1-10.mdx (contents re-listed: release-notes.mdx, 1-8.mdx, 1-9.mdx, 1-10.mdx). Last verified release v1.9.0 (11-11). 106★. | v1.9.0 2026-11-11 (last verified) | proprietary | 5 | **WATCH (law source; feed route dead)** | The probe trio holds; nothing to re-litigate. |

## Proposals

### Proposal 1 — ADOPT brief: unattended-run permission resolution (deny with guidance, never park forever)

**Precedent (verified this run):** Paseo #11179 (PR body fetched in full) —
unattended Hub-dispatched runs, and delegated subagents they spawn, could hit
unexpected tool permission prompts even in `bypassPermissions` mode (e.g. Claude
Code prompting on wildcard deletes). "Because no person is watching an unattended
Hub execution, the tool call blocks indefinitely until Hub kills the run for idle
timeout." The fix classifies agents by execution origin — `owner.kind === "daemon"`
for Hub-dispatched roots, and any delegated descendant found by walking
`paseo.parent-agent-id` across live agents and persisted storage — and denies
unexpected permission requests immediately with a non-interrupting deny carrying
actionable guidance, before entering pendingPermissions, raising permission
attention, or dispatching `permission_requested` to interactive clients; a
resolved request is cleared from pending state so stale entries never resurface;
interactive user agents and interactive user-spawned subagents are unchanged.

**Our gap (verified at effect/v4 `7f8b37ae` and dev `e901cc68`):** the park IS our
designed behavior. `policyAllows` (runner.ts:219) auto-answers only when the
agent's policy matches (runner.ts:476); every other request parks — the approval
transcript item is written, `hooks.onPermissionRequest(report)` notifies the plane,
and the runner awaits a verdict that arrives "on the heartbeat." The plane flips
the task to `needs_permission`: excluded from claims, no attempt burn, no
failure_code, **the node keeps the lease and holds the native session open**
(protocol.ts:358-362, :442-446; store.ts:1252-1267 — a requeue from
needs_permission abandons the parked attempt). That contract is right for a human
who asked for the run. For a run whose origin is not an interactive human — an
agent-delegated run, or a scheduled/wakeup-dispatched run when the trigger lane
opens — nobody is coming: the run parks holding the harness process open
indefinitely, the exact Paseo incident. The 11-17 explicit-ask extension brief
(row: ask > autoAllow > null-legacy precedence) makes the exposure wider, not
narrower: every ask-class prompt that reaches an unattended run becomes a
permanent park.

**Work (scoped runner/policy change, no new deps):**

1. Record the execution origin at birth: a task created by a human interaction is
   `interactive`; a task dispatched by an agent, a chain, or (when it lands) a
   schedule/wakeup is `dispatched`. Recorded on the task row at create time —
   runtime lifecycle never re-derives it (the record-at-birth law, the P2
   addendum pattern from the standing runner-honesty row).
2. The park gate consults the origin: a `dispatched` run's unexpected permission
   request resolves itself as a **deny with guidance** — the approval item is
   written as denied (the transcript shows the ask and the self-resolution), the
   task fails with the existing `agent_error.permission_denied` code (never
   retried, per the PermissionDecision contract), and the failure message names
   the fix: the tool to allowlist in `permissionPolicy`, or the ask to pre-approve
   before dispatch.
3. Delegated descendants inherit the origin (the parentage walk), so a sub-run an
   agent spawns mid-run cannot park the family.
4. `interactive` roots park exactly as today — zero behavior change for the human
   path.

*Regression plays (pre-registered):* (a) a dispatched run whose policy does not
cover the requested tool terminates with `agent_error.permission_denied`, the
approval item recorded as denied, guidance naming the policy fix, and no
`needs_permission` row left behind; (b) an interactive run with the same policy
parks as today; (c) a dispatched run's delegated child auto-denies while an
interactive run on the same node parks (the #11179 test shape).

### Proposal 2 — ADOPT brief: cancel settlement + teardown escalation (the standing runner-honesty brief's teardown tranche)

**Precedent (verified this run):** Paseo #11152 (PR body fetched in full, with
live QA numbers) — Stop sent ACP `session/cancel` and resolved `interrupt()`
immediately; a subprocess that ignored the notification stayed alive with its
foreground turn open, and every later message failed with "A foreground turn is
already active" until manual reload. Fix: cancel pending permissions, send
`session/cancel` (a stalled stdin write cannot block the deadline), wait up to a
10s grace for the in-flight `session/prompt` turn to settle — responsive
subprocesses settle immediately and are NOT killed; overlapping interrupts
coalesce onto one in-flight interrupt/retirement emitting terminal events once;
past the grace, SIGTERM (2s grace) → SIGKILL with terminal/stdio cleanup and
late callbacks guarded so no duplicate `turn_failed` races; resumable providers
transition idle and transparently reload a fresh PID on the next prompt
(`session/load`); non-resumable providers retire with a clear error ("unresponsive
process was stopped; the provider does not support session resume"). Live QA:
responsive child settled in 47ms and stayed alive; hung resumable escalated in
12,052ms and the next prompt reloaded a fresh PID; hung non-resumable escalated in
10,028ms; zero surviving child PIDs after shutdown. Sibling: #11143 (body-verified)
— three child-process leak classes: duplicate provider processes on concurrent
resume (single-flight violation), a pre-init cancel that permanently blocks idle
reaping, and unbounded headless generation pinning a ~250MB process.

**Our gap (verified at effect/v4 `7f8b37ae` and dev `e901cc68`):** we DO send
`session/cancel` (runner.ts:595-599 on the heartbeat cancel flip; :681-682 before
prompt), but there is no settlement wait and the teardown is unreachable while a
turn hangs: the outcome is `Promise.race([drive, exited])` (runner.ts:751), `drive`
resolves only when `session/prompt` returns, and the kill ladder —
`child.kill("SIGTERM")` (:755), SIGKILL after 3s (:756), race timeout 3.5s (:757) —
sits AFTER the race. The runner's only timers are the 500ms exit-attribution
grace, 3s, and 3.5s, all post-drive; the in-flight prompt carries no deadline
(grep-verified). A harness that ignores `session/cancel` pins the drive promise,
the kill ladder never runs, the child survives the plane-side reap, and the
attempt row waits. Our per-attempt fresh child makes the poisoned-next-message
class smaller than Paseo's, but the hung-attempt + orphaned-child class is
verified present; the concurrent-resume duplicate-spawn class returns the moment
session reuse lands.

**Work (scoped runner change, no new deps):**

1. After `session/cancel`, race the drive promise against a **named, configurable
   cancel-settlement deadline** (house pattern: a named constant with a test, in
   the Paseo 10s class). On expiry, run the existing SIGTERM→SIGKILL ladder and
   settle the attempt as cancelled (the outcome mapping at :759 already carries
   it).
2. Guard the late resolution: a drive that resolves after settlement must not
   resurrect or overwrite the cancelled outcome (no duplicate terminal events).
3. Overlapping cancels coalesce onto one settlement+kill operation.
4. The failure code names the class (e.g. `platform.harness_unresponsive` beside
   the existing `platform.*` family) so the resumable-codes decision
   (protocol.ts:269-270) can admit it deliberately — an unresponsive harness
   cannot corrupt the recorded transcript, which is the resumable-side test.
5. Single-flight spawn guard (the #11143 leak 1 class) documented as a law for
   the session-reuse moment: overlapping resumers of one agent session must
   coalesce onto one child process.

*Regression plays (pre-registered):* (a) a harness that ignores `session/cancel`
(and SIGTERM) terminates the attempt within deadline+kill window, outcome
cancelled, zero surviving child PIDs; (b) a responsive harness settles fast and
its child is NOT killed by the cancel path; (c) a reply arriving after settlement
never flips the outcome back; (d) two concurrent cancels produce one kill ladder
and one terminal event.

### Proposal 3 — ADOPT brief: self-hosted instance access allowlist (one list, every credential class, fail-closed)

**Precedent (verified this run):** Multica #11724 (MUL-10310, PR body fetched in
full, merged 11-28T17:06Z, +1,374/−57) — signup allowlists did not apply to
existing accounts, invitations bypassed them, and nothing restricted API calls
after sign-in. Shipped `ACCESS_ALLOWED_EMAILS`: comma-separated,
case-insensitive; entries are exact addresses or whole domains (`*@example.com`);
empty list = no change. Enforced at sign-in (refuse before a code is sent or an
account is created) AND at the API (HTTP auth middleware, daemon auth middleware,
WebSocket auth — 403 for non-matching accounts across session JWTs, PATs, task
tokens, cloud PATs, daemon tokens; existing accounts and invited users included);
emails looked up once and cached for process life; side channels (Connected Apps
gateway, plugin callback tokens) check the list themselves — the gateway checks
the run's originator, a callback acting for a member checks that member; denials
carry `code: access_not_allowed`; web/desktop end the session at boot AND
mid-session, and the login page names the refusal instead of retrying behind a
loading screen; an invalid entry **refuses server start** so a typo can neither
silently open the instance nor lock everyone out; wired into `.env.example`,
docker-compose.selfhost.yml, Helm; documented in every locale.

**Our gap (verified at effect/v4 `7f8b37ae` and dev `e901cc68`):** zero surface —
`ALLOWED_EMAILS`/`allowedEmails`/`access_allowed` grep to nothing at either head.
The admission seam exists and is strong: `gatewayAuth`'s `approved(subject)`
callback (packages/core-auth/src/auth.ts) maps OIDC subjects to approved members
at the gateway — but it is per-gateway code configuration, not an operator-managed
list, and nothing restricts a credential after admission. Stellarc is the
self-hostable inert control plane; the operator-side "who may use this instance at
all" law is unfilled, and the plane's credential population (browser sessions,
API keys, node registration tokens) is exactly the surface Multica's middleware
sweep had to cover.

**Work (feature, no new deps):** one operator-managed access list (exact address
or domain entries; env + self-host config surface; empty = behavior
byte-identical); enforced at the admission boundary for every credential class the
plane issues or accepts — not per-route, the identity middleware; node
registration tokens bound to an owner inherit the owner's admission; invalid
config fails startup in both directions (an entry that cannot be parsed must not
open the instance, and must not lock everyone out of a previously-open one — the
Multica both-ways failure mode, stated in their own PR); denials carry a named
error code and evict live sessions mid-session, with the client rendering the
refusal rather than retrying; `.env.example` + compose/helm wiring + self-hosting
docs.

*Regression plays (pre-registered):* (a) a non-matching session gets 403 with the
named code mid-session and the client ends the session (not a loading-screen
retry loop); (b) a matching PAT and a matching node token keep working; (c) an
invalid entry refuses server start; (d) an empty list changes nothing
(byte-identical); (e) a run dispatched by an already-denied connected-app
originator is refused at the side channel.

### Proposal 4 — fold pack (no new Stellarc surface; acceptance lines folded into standing rows)

- **Paseo #11036 → the remote-node preview-URL row (P1–P5 brief, filed 11-27):**
  the OUTBOUND half — plugins expose local HTTP services at public URLs through
  daemon-owned tunnel providers (cloudflared quick tunnels + tailscale funnel;
  `TunnelManager` owns each exposure and its lifecycle end to end — closed on
  stop/reload/disable/crash/shutdown; `tunnel.manage` gates open/close,
  `daemon.read` gates reads; RPCs + a change event; feature-gated
  `server_info.features.tunnelProviders`; both built-ins report availability and
  launch with `shell: false` so a missing CLI reads "not installed"). When the
  P-lane brief executes, extend it: **P6 — an outbound exposure rides the same
  daemon-owned lane**: one pluggable tunnel primitive with named providers and
  reported availability (never a per-feature tunnel binary), every exposure's
  lifecycle owned (no orphan tunnels), open/close permission-gated, and a
  change event for observers.
- **Paseo #11135 → the approval-lifecycle / ask-surface ladder row:** ACP form
  elicitations render as native question cards — the shared ACP client advertises
  `clientCapabilities: { elicitation: { form: {} } }` and maps `elicitation/create`
  (`mode: "form"`) onto the existing question-card contract; tool permissions and
  elicitations share one pending map so deferred turns, turn-end, interrupt,
  close, and process-failure cleanup stay consistent; out-of-turn/url-mode/
  mismatched requests decline cleanly (never hang); never auto-accepted in
  auto-accept modes; bad responses decline instead of failing the session.
  Elicitation is zero in our code (grep-verified at both heads; ACP SDK pinned
  2.12.0) — the ask-surface law's protocol-native rung rides the NEVR-309 ACP
  bump, joining #10862 (OMP ask forms, 11-26) and Devin's per-tool permission
  cards.
- **Paseo #11145 → the C11 row (brief filed 11-27):** the emission-side twin —
  a reconnect that re-delivers state must re-deliver ONLY what changed: baselines
  seeded from the client's post-response state (changes mode holds only entries
  past the cursor — a snapshot-diff comparison re-emits everything), bursts
  coalesced latest-wins and paced without holding the flush lock (causal
  single-item updates emit immediately, never queued behind a draining burst),
  retained snapshots served stale-while-revalidate in a bounded LRU, and client
  deltas batched once per frame (200 store commits → 1) with authoritative
  boundaries flushing first. C11's law gains the server half: the emission lane
  is burst-bounded by construction too.
- **Paseo #11169 → the G7–G14 pack row (brief filed 11-27):** the provenance half
  of G14 — non-agent senders (plugins, UI surfaces) queue without spoofing agent
  provenance (the pre-fix alternatives were interrupting in-flight tool calls or
  wrapping user messages in fake agent envelopes); queued non-agent prompts
  deliver as plain user prompts (never agent-kind envelopes), idle targets start
  immediately, delivery receipts name the mode, and an older runtime is probed
  via a feature flag before anything hits the wire.
- **Paseo #10924 → the background-work row (§G, landed 11-07):** the settlement
  half — a turn whose background tools are still open does not settle on an
  interim reply + usage update; the quiet window stays long (120s) until the
  qualifying tools complete, so the follow-up wakeup lands in the same turn and
  a `wait`-style consumer never reads a stale interim status.
- **Paseo #11137 (+ #9328) → the plugin-transit / binary lane row (#8527):**
  attachments ride the binary upload channel (chunked, containment-checked,
  size-capped) and attach by reference — never base64-in-JSON on the control
  channel (relay frame caps, 16MiB queue overflow, socket close 1001); an older
  runtime keeps working because only an unknown optional field is stripped (no
  silent drops, no capability-gated fallback branches).
- **Paseo #11143 → the process-honesty row:** the three leak classes (duplicate
  spawn on concurrent resume; pre-init cancel blocking reaping forever; unbounded
  headless generation pinning ~250MB) — the brief-2 precedent lines above.
- **Paseo #8070 → the notification lane row:** the presence half — an agent's
  finished-run push is suppressed while a client is present (activity within 3
  minutes) and focused on that agent, and presence counts touches and typing
  (root touch events — the first event of a scroll suffices; text-input
  onChangeText for hardware keyboards), reaching every connected host's tracker,
  with an honest what-counts table (modal-overlay touches, wheel-only scrolls,
  streaming output, programmatic scrolls excluded — programmatic scroll cannot be
  told from input).
- **Paseo #11186 → the model-lane line:** catalog curation (per-provider
  `shownModels` overlays at publish time, `legacy` flags never the default,
  cross-provider search ranking match-strength first, folded older-models groups,
  composer focus restored after picking) — the picker-side answer to the
  model-catalog churn Copilot's weekly deprecation tables show from the provider
  side.
- **Devin Nov 27 → the Bots / agent-as-principal row:** a group share can enable
  Bot-to-Bot messaging (bot-to-bot as a share-gated capability); nightly memory
  refinement uses rules written for Bot memory (a principal's memory rulebook is
  not a user's); machine config labels offered as their own platforms (capability
  honesty at the session menu). Honesty lines: model availability and security
  profiles as searchable lists; Cmd+K rerun onboarding; secret references
  highlighted in MCP forms including hyphenated names.
- **OpenHands #20127 → the maintenance-honesty row:** the dated maintenance map
  continues on a daily cadence — a discipline signal, not a one-off.

---

Verification appendix (fetched 2026-11-28 21:03Z, window 11-27T20:06Z→11-28T21:03Z):
GitHub API — getpaseo/paseo (meta 26,121★/pushed 11-28T20:42:41Z; releases
unchanged, v0.18.1 11-27T18:06:05Z newest; 52 window-precise merged PRs via the
search API; PR bodies fetched in full for #11179, #11152, #11143, #11036, #11135,
#11145, #11169, #10924, #11186, #11073, #8070, #11137), multica-ai/multica (meta
58,272★/pushed 11-28T17:06:36Z; v0.13.0 stands; 1 window PR, body fetched in full:
#11724/MUL-10310), OpenHands/OpenHands (meta 94,497★/pushed 11-28T20:46:43Z;
v1.46.0 stands; 4 window PRs read from the list), makeplane/plane (meta
63,318★/pushed 11-27T09:36:15Z unchanged; v1.5.1 stands; 0 window PRs,
search-verified), hcengineering/platform (meta 28,218★/pushed 11-09T14:14:12Z
frozen), Factory-AI/factory (meta 106★/pushed 11-20T07:57:01Z; npm
@factory-ai/droid Not found re-probed; default-branch commits re-read, newest
11-20T07:55:13Z; docs/changelog contents re-listed, ends 1-10.mdx). Changelog
sources: docs.devin.ai/release-notes/overview.md (49914 bytes, parsed in full;
newest entry November 27, 2026; RSS pubDates read from
release-notes/overview/rss.xml — newest 11-28 03:12:04Z; the devin.ai/*.md route
404s — route note recorded in the Devin row), linear.app/changelog (rendered in a
real browser; full entry text extracted; newest Nov 12 — quiet day 16),
cursor.com/changelog (rendered in a real browser; newest Nov 6 — quiet day 23),
github.blog label feeds re-fetched with pubDates (route moved: feed.xml 404s;
`/changelog/feed/` and `/changelog/label/copilot/feed/` live; newest Copilot entry
11-25 22:18Z, general newest 11-25 16:40Z — nothing in window). Tooling note:
web_search/web_extract are dead on this profile (9router, no registered provider)
— all web reads above ran via curl and a real browser (browser_exec); GitHub via
`gh api`. Stellarc gaps at dev `e901cc68` and effect/v4 `7f8b37ae` (git grep, both
heads): steer/activeTurnBehavior — zero code hits (scout docs + a11y spec +
contracts doc only); ALLOWED_EMAILS/allowedEmails/access_allowed — zero;
tunnelProvider/cloudflared/tailscale — zero code (one old .forge spec);
elicitation — zero code (ACP SDK pinned @agentclientprotocol/sdk 2.12.0,
package.json:26); session/cancel — sent at runner.ts:595-599/:681-682, kill
ladder SIGTERM/SIGKILL at :755-756 unreachable until the drive race resolves, no
prompt deadline (grep: 500ms/3s/3.5s timers only, all post-drive); permission
park — policyAllows runner.ts:219/:476, park + verdict wait below, needs_permission
lease semantics protocol.ts:358-362/:442-446 + store.ts:1252-1267; presence —
pushes.ts has no presence concept; base64 in app code — prepare-avatar-image.ts
only (no transcript-attachment surface). effect/v4 head `7f8b37ae` (NEVR-866
#381), dev HEAD `e901cc68` (NEVR-850 #379).
