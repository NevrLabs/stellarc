# Scout — Competitors, 2026-11-29

Beat: **competitors**. Delta window: 2026-11-28 21:03 UTC → 2026-11-29 19:01 UTC
(~22h — competitors last ran 11-28). Every claim verified against the GitHub API
(`gh api` — repo metadata, release tags, window-precise `merged:>=` PR searches per
repo, full PR bodies for the load-bearing numbers), fetched changelog sources
(Devin via `docs.devin.ai/release-notes/overview.md` + `rss.xml`; Copilot via
github.blog label feeds — the moved routes from 11-28 re-used), or a real browser
render (Linear and Cursor — curl still gets JS shells). `web_search`/`web_extract`
remain dead on this profile (9router backend, no registered provider) — primary
sources above carry the run. The Effect decode behavior in Proposal 1 was verified
by executing a probe against the real pinned `effect@4.1.7` with Bun, not by
reading docs. Context: Stellarc = self-hostable, inert control plane (v2 charter)
+ BYO-agent runtime over ACP; `docs/steal-reject-matrix.md` and `docs/v2-charter.md`
are the standing filters. Dev HEAD this run: `4c80d00c` (NEVR-837 #383 — the
tauri 2.13 tag-day fold); effect/v4 head `7f8b37ae` (unchanged since 11-28); all
Stellarc gaps re-verified at both heads.

## The one-line read

**Two ships in one window, both aimed straight at our seams. Multica #11790
(+14,097/−965) encrypts agent secrets at rest — agent `custom_env`, `custom_args`
and MCP configs sealed AES-256-GCM under KMS-wrapped data keys, credential-shaped
args masked for callers who cannot see them, operator key rotation without
downtime — while our plane stores `agent.mcp_servers` as plaintext JSON and echoes
the env values back on every agent list and create (verified at both heads; zero
crypto in the production plane beyond `Redacted` for DATABASE_URL — corrected
at triage: the v4 tree's toolgw spike already carries AES-256-GCM envelopes,
see Proposal 2's correction). Paseo #11284 (+952/−123) fixes
forward-compatibility on the wire: a newer peer's extra field or unknown
list variant used to cost the whole message; now an unknown variant inside a list
costs one element, with skipped paths logged. A live probe against our pinned
`effect@4.1.7` proves our items ingest has exactly their defect: extra keys are
already tolerated, but one unknown `ItemKind` inside a 500-item batch rejects the
whole report — the node's `PlaneError` then kills the attempt and the batch's
transcript.** Paseo shipped 33 merged PRs without a tag (v0.18.1 stands; pushed
11-29 18:39Z; 26,248★ +127): the headline is **#11141 (+9,306/−3),
`@getpaseo/workflows` — a runtime-agnostic, subject-keyed durable state-machine
engine** (pure JSON IR compiled byte-identically from a TS DSL and YAML; narrow
`WorkflowStore`/`AgentRunner`/`GateSink`/`WorkflowIntegration`/`Clock` seams;
native human gates with timeout and choice; bounded cycles via `maxLoops`;
subject conflict policies ignore/cancel_previous/queue/signal; auth leases
revoked on every step exit) — the automation lane's engine shape, pre-registered
as design reference, never a dep. Multica's quieter pair matters for agent-native
identity: #11791 writes a run's personal records under the **trigger's** account,
not the runtime owner's (a run acts, records accrue to the human who asked);
#11792 makes every refusal explain itself (refused + why + what to do next —
refusals that failed silently were their own bug class). Everything else is
quiet: Devin quiet day 2 (newest pubDate 11-28 03:12Z, entry dated Nov 27),
Linear quiet day 17 (browser-rendered, newest still Nov 12), Cursor quiet day 24
(newest still Nov 6), Copilot quiet day 5 (newest 11-25 on both feeds),
OpenHands 2 chores (third consecutive daily maintenance map), Plane refrozen
day 4 (0 merged PRs, pushed_at unchanged), Huly frozen day 25, Factory frozen
day 9 (metadata re-read).
→ Proposal 1: **forward-compatible items ingest** (Paseo #11284 precedent;
probe-verified defect at our seam — one unknown kind, whole batch lost, attempt
killed). Proposal 2: **agent MCP env sealed at rest + never echoed** (Multica
#11790 precedent; plaintext JSON + echo verified at both heads). Proposal 3:
**the workflows engine shape** (Paseo #11141 — WATCH, pre-registered
acceptance lines for the automation lane).

## Findings

| Name | What shipped (verified) | Version / date | License | Maturity (1–5) | Verdict | Why it matters for Stellarc |
|---|---|---|---|---|---|---|
| **Multica** | **v0.13.0 (11-25) stands — no new tag; 6 merged PRs in window; pushed 11-29T11:07:36Z; 58,365★ (+93).** **#11790 (+14,097/−965, body fetched in full): harden auth, encrypt agent secrets at rest, rotate integration keys.** The at-rest tranche (MUL-10314): agent `custom_env`, `custom_args`, `mcp_config` and workspace MCP configs sealed with **AES-256-GCM under KMS-wrapped data keys** (`MULTICA_DATA_KEY_KMS_KEY_ID`; design + runbook in `docs/agent-secret-encryption.md`); **credential-shaped args masked for callers who cannot see MCP config**; process hardening + Helm `securityContext`; `MULTICA_AGENT_SECRET_WRITE_MODE`. Rotation: integration secrets open under `MULTICA_<NAME>_SECRET_KEY_PREVIOUS`, `rekey_secrets` re-seals stored values without downtime (runbook in `server/cmd/rekey_secrets/`). Self-hosted default unchanged: no new vars → plaintext, sign-in behavior as before. Auth tranches: verification codes stored as an **HMAC digest bound to the email** (5 attempts/code, 15-min lockout after 10 consecutive failures, dev fallbacks only in dev modes, rate limiting stays on when Redis is down — MUL-10315); CLI callbacks limited to **loopback** (opt-in RFC 1918 behind `ALLOW_PRIVATE_CLI_CALLBACK`, explicit authorize step; single-use Google OAuth `state`; Desktop accepts only the deep link for the sign-in it started — MUL-10288); **a task-token run acts with the LOWEST role among the runtime owner, agent owner, triggering and accountable members; account/membership/invitation routes require a human or the caller** (MUL-10311); task delivery and comment replay recheck the starter is still a member, and revoked memberships/PAT-cache entries cannot be re-cached by an in-flight lookup (MUL-10287); workspace settings, MCP library, runtime profiles, VCS connections and agent permission/secret fields **refuse machine credentials**; runs no human triggered are capped at member (MUL-10286); backlog promotion starts only agents the caller may invoke (MUL-10363). **#11791 (+394/−48, MUL-10374): personal records for the person who runs their own agent.** A task token authenticates as the runtime owner; before, a member's own agent on a shared runtime saved pins/views under the OWNER's account. Now `TaskRun.Trigger()` names the person a run may keep records for (the human who triggered it, if the agent is theirs or unowned); `RequireTrigger`/`PreferTrigger` middleware swaps the request identity onto the trigger (liveness + still-a-member rechecked); the role cap includes the trigger's row; agents/skills/squads/workflows/runtimes keep the everyone-behind-the-run rule. **#11792 (+498/−94, MUL-10374): explain refusals that failed silently.** Desktop deep-link rejections surface as localized toasts with the reason; the CLI LAN-callback error names three ways forward (SSH forward, `--token`, self-host flag); a guess against an email with no live code no longer counts toward that email's lockout; backlog promotion returns `blocked`/`invocation_not_allowed` and posts a system notice (naming neither the mover nor the agent's settings); human-only routes share one message; machine-credential cap refusals name the capped role and required roles. #11782 (+191/−35) documents `ACCESS_ALLOWED_EMAILS` + restricted run-log tool details across all 6 locales (the 11-28 allowlist brief's docs fold). | v0.13.0 2026-11-25 (stands) | proprietary, 58,365★ | 5 | **ADOPT (2 briefs: secrets-at-rest + no-echo; refusal-honesty folds)** | Stellarc's plane stores the exact field class Multica just sealed: `agent.mcp_servers` (with `env: [{name, value}]`) as plaintext JSON (`tx.json` at store.ts:948-950), echoed on agent list AND create responses. BYO-agent means credential-shaped values WILL live in that column (MCP server tokens). The trigger-not-owner record law and the explain-every-refusal law fold into our actor/honesty rows. |
| **Paseo** | **v0.18.1 (11-27) stands — no new tag; 33 merged PRs in window (11-28 21:12Z → 11-29 18:39Z); pushed 11-29T18:39:20Z; 26,248★ (+127).** **#11141 (+9,306/−3, body in full): `@getpaseo/workflows` durable state-machine package (Slice 1).** Standalone, runtime-agnostic, **subject-keyed** workflow engine: one pure JSON `WorkflowIR` compiled **byte-identically** from a declarative TS DSL (`defineWorkflow`, `step.*`, `ref`, `expr`, `tpl`) and YAML (incl. 1-state trigger shorthand); narrow seams — `WorkflowStore`, `AgentRunner`, `GateSink`, `WorkflowIntegration`, `Clock` — so Hub and Daemon share one engine with no DB-driver or provider-SDK coupling; exactly 5 public entrypoints, `internal/*` unreachable, runtime deps only zod/ajv/js-yaml; statically validates transition targets, terminal states, **bounded cycles** (`maxLoops` + `on.max_loops_exceeded`), step expression references, gate choices; 4-slot integration contract (triggers/steps/auth/tools) receiving only `IntegrationContext` (scopeId, storage, connections, ingest, fetch, log, now) — zero database or engine handles; engine supports sync/suspended steps, race-free `wait.workflow` (`outputKey` + `dispatchIfMissing`), **native human gates** (choices + timeout), `sleep` + `tick()`, **subject conflict policies** (`ignore`/`cancel_previous`/`queue`/`signal`), `pause`/`resume`/`cancel`, guaranteed **auth lease revocation on every step exit or transition into a wait/gate**; zero-mock in-memory test kit; independent 0.1.0 semver. Non-goals: not yet wired into server/Hub, no Postgres/SQLite stores, no CLI/visual editor. **#11284 (+952/−123): accept newer fields and list variants instead of dropping whole messages.** A strict object rejected a message for ONE extra key; one unknown tag in a list failed the WHOLE list (a timeline page with one unknown entry → RPC waits until timeout; an unknown provider event → plugin connection closed). Fix: parse through `safeParseSkippingUnknownVariants` — when every failure is an unknown tag/enum INSIDE a list, remove those elements and validate once more, classifying from the issue list (same behavior over AOT validators and Zod); skipped paths logged (`Skipped message elements… ["message.payload.entries.1"]`); stays strict ON PURPOSE for hand-edited `config.json`, legacy browser-automation targeting fields, and fail-closed plugin lifecycle hooks. **#11322 (+492/−155): stop holding a copy of every cached transcript in renderer memory** — the replica cache kept every stored row (full JSON payload) in an in-memory index just to count bytes (~43 MB of a 281 MB heap); now row stores report sizes without payloads (SQLite `length(CAST(payload AS BLOB))` measures in native code; IndexedDB gains a `payloadBytes` index, v1→v2 upgrade drops unsized rows); failing-first tests including heap-snapshot regression locks; live Chromium QA: 0 payload strings retained vs 10.6 MB before. **#11273 (+96/−10): idle Claude agents stay ready after a clean exit** — exit code 0 + no work in flight = agent stays idle (was: error); next message starts a fresh process and resumes; lost work is reported before the background inventory clears. **#10915/#10917: resume honesty pair** — the CURRENT system prompt is re-sent after resume, and current plugin instructions are applied when Claude resumes (a resumed session never runs stale config). **#10655: `permit ls` lists pending permissions of background agents** (CLI visibility into parked prompts). **#11329: the daemon stays alive when a Pi extension prompt fails** (fault isolation). #8498 plugin-transformed replies stay distinct in chat history; #11265 agent metadata survives reload for plugins; #11281 image sends to plugin providers with vision fallback on older daemons; #11266 no hydrating unrelated workspaces on single-ID lookups; #10723 agent-logs timeouts on large histories; **#10937 the composer/picker show the agent's actual thinking level when the model's list leaves it out** (was: "opus · Low" while running `--effort=xhigh` — the displayed config must match the running config); #11238 Windows terminals start when ConPTY's output worker is slow; #11318 Gboard/double-space no longer corrupt Android terminal input; #11313 Android Back steps back a page in Agent settings; #11320 keyboard closes when opening a file from the Files tree; #11280/#11295 model-picker stability + settings profiles; #11312 one DEC 2031 report per theme switch; #11336 live shell events in Codex steering tests (the steering test matrix grows). | v0.18.1 2026-11-27 (stands) | source-available (NOASSERTION), 26,248★ | 5 | **TRIAL (forward-compat brief + workflows pre-registration)** | #11284 is our items-ingest defect, live-verified (see Proposal 1). #11141 pre-registers the automation lane's engine contract before Stellarc ever charts one. #11322's "never hold payloads to count bytes" and #11273's "a clean exit is not an error" pin laws for our future sync cache and harness-state surfaces. |
| **Devin (Cognition)** | **Quiet day 2 — no new entry.** RSS re-fetched: newest pubDate 2026-11-28 03:12:04Z (entry dated November 27, 2026) — before this window's start; `overview.md` re-parsed (277,516 bytes), newest entry heading still "November 27, 2026". | changelog 2026-11-27 (newest; pubDate 11-28 03:12Z) | proprietary | 5 | **WATCH (law source — Bots lane)** | Carried rows stand (Bot-to-Bot via group share, Bot-memory rulebook split, machine-config platforms). |
| **OpenHands** | **v1.46.0 (11-25) stands — no new tag; 2 merged PRs in window: #20149 the dated maintenance map 2026-11-29 (third consecutive daily map — the discipline continues) and #20146 dependabot i18next 27.2.2→27.2.3; pushed 11-29T14:37:56Z; 94,555★ (+58).** | v1.46.0 2026-11-25 (stands) | MIT, 94,555★ | 5 | **WATCH (maintenance-honesty row)** | Quiet; the daily dated maintenance map is itself the signal. Fold-line only. |
| **Plane** | **v1.5.1 (11-25) stands — 0 merged PRs in window (search-verified); pushed_at still 11-27T09:36:15Z (unchanged from 11-27/11-28 reads); 63,393★ (+75). Refrozen day 4.** | v1.5.1 2026-11-25 (stands) | AGPL-3.0, 63,393★ | 4 | **WATCH (sweep concluded; refrozen)** | Nothing to re-litigate. |
| **GitHub Copilot** | **Quiet day 5 — no entry in window.** Both feeds re-fetched with pubDates (`/changelog/feed/`, `/changelog/label/copilot/feed/`): newest Copilot entry still 11-25 22:18Z (code-review billing defaults to the org); general changelog newest also 11-25. | changelog 2026-11-25 (newest) | proprietary | 5 | **WATCH (tracker-lane entrant)** | Carried rows stand (billing-default, issue-statuses boards). |
| **Linear** | **Quiet day 17 — changelog re-rendered in a real browser (curl returns a JS shell; render carries full entry text); newest entry still November 12** (BYOK + the agent-transcript honesty five). | changelog 2026-11-12 (newest) | proprietary | 5 | **WATCH (pattern → BYOK + honesty lines)** | Nothing new; carried rows stand. |
| **Cursor** | **Quiet day 24 — changelog re-rendered in a real browser; newest entry still 2026-11-06** (Voice Chat with Agents). | changelog 2026-11-06 (newest) | proprietary | 5 | **WATCH** | The voice pre-registration stands. |
| **Huly** | **Twenty-fifth consecutive quiet day — pushed_at still frozen at 11-09T14:14Z; 28,224★ (+6).** | platform trunk 2026-11-09 | EPL-2.0, 28,224★ | 3 | **REJECT (stands)** | No agent story; nothing to re-litigate. |
| **Factory (Droids)** | **Frozen day 9 — repo metadata re-read: pushed_at still 11-20T07:57:01Z, 106★.** Last verified release v1.9.0 (11-11); docs/changelog ends 1-10.mdx (as of the 11-28 probe). | v1.9.0 2026-11-11 (last verified) | proprietary | 5 | **WATCH (law source; feed route dead)** | Probe trio held on 11-28; metadata-only re-read this run. |

## Proposals

### Proposal 1 — ADOPT brief: forward-compatible items ingest (an unknown item kind costs one element, never the batch)

**Precedent (verified this run):** Paseo #11284 (PR body fetched in full) — when a
newer daemon, app, or plugin added a field or a new kind of item, an older reader
threw away the **whole message**: strict objects rejected for one extra key, and
one entry with an unknown tag failed an entire list (a timeline page with one
unknown entry made the RPC wait until timeout; an unknown provider event closed
the plugin connection). Their fix classifies decode failures from the issue list:
when every failure is an unknown tag or enum value **inside a list**, the reader
removes those elements and validates once more — an unknown variant costs one
element, not the message — with skipped paths logged. Known variants with
malformed fields still fail; semantics-changing values stay capability-gated;
hand-edited config stays strict on purpose.

**Our gap (verified at effect/v4 `7f8b37ae` and dev `4c80d00c`, plus a live
probe):** the plane's node ingest decodes `POST /v1/node/tasks/:id/items` through
`Schema.decodeUnknownEffect(Items)` (http.ts body() helper, effect/v4
packages/agents/src/http.ts:88-104) — and `Item.kind` is a **closed literal
union** (`ITEM_KINDS`, protocol.ts:36-49; dev's copy at protocol.ts:172-182), so
a node running a newer protocol that emits a new item kind fails the WHOLE
report. A probe against the actually-pinned `effect@4.1.7` (Bun, executed, not
read from docs) confirms the split: an extra key on the report object is already
ACCEPTED (Effect's default ignores unknown properties — Paseo's strict-object
half of the problem does not exist here), but one unknown enum value inside the
items array REJECTS the whole message ("Expected … at [items][1][kind]"), and a
missing required field rejects too (correct). The blast radius is then verified
down the chain: the node's `onItems` calls `plane.call` (apps/stellarc-node/src/
main.ts:149-151), which THROWS `PlaneError` on any non-2xx (main.ts:87-106); the
runner folds item flushes into `flushing.then(() => hooks.onItems(items))`
(runner.ts:559-564), so the rejection propagates and kills the attempt — one
unknown item kind from a newer harness/node loses up to a 500-item transcript
batch AND the run. This is a plane/node version-skew surface by construction
(nodes are independently upgradable, BYO-agent); the wire journal is the system
of record, and today a single unknown element can destroy a slice of it.

**Work (scoped protocol/ingest change, no new deps):**

1. Tolerant element decode at the items route only (not a general schema
   loosening): decode each `Item` individually; an element whose ONLY failures
   are unknown `kind` literals (or any closed-literal field) is dropped and its
   `{seq, kind}` recorded; every other element persists as today. A known kind
   with a malformed/missing field still rejects that element — and the report
   fails rather than silently shrinking (Paseo's known-bad rule; the transcript
   must not lose known-shaped items invisibly).
2. The skip is DATA, never silence: the response (or a log/event line) carries
   the skipped `{seq, kind, path}` list, so an operator sees that a node is
   running ahead of the plane's protocol — the same signal Paseo logs as
   `Skipped message elements…`.
3. `Item.body` is already `Schema.Unknown` — bodies stay open; the plane's
   renderers already must handle unknown body shapes. This proposal touches
   `kind` only.
4. Node-side pair (small, same PR or a rider): a 4xx from the items POST must
   not kill the attempt — the runner's flush chain isolates item-send failure
   from the drive loop (log + continue; the transcript can be re-sent on the
   next flush since items are seq-keyed and the store is append-idempotent by
   seq).
5. Contract test: a synthetic report with one unknown-kind element between two
   valid ones persists the two, records the skip, and returns 200; the probe's
   three cases (extra key / unknown-in-list / missing-field) become the
   regression matrix.

*Regression plays (pre-registered):* (a) a newer node's batch containing one
unknown-kind item persists every known item and reports the skipped seq+kind;
(b) an extra key on the report or an item is accepted (already true today —
locked by test so it stays true); (c) a known kind with a bad field fails the
report, never a silent shrink; (d) the node survives a 4xx on items (logged,
attempt continues, items re-flushed by seq).

### Proposal 2 — ADOPT brief: agent MCP env sealed at rest + never echoed (the BYO-agent credential column)

**Precedent (verified this run):** Multica #11790 (MUL-10314 tranche, PR body
fetched in full, +14,097/−965) — agent `custom_env`, `custom_args`, `mcp_config`
and workspace MCP configs are now sealed with **AES-256-GCM under KMS-wrapped
data keys** at rest; **credential-shaped args are masked for callers who cannot
see MCP config**; operators rotate keys without downtime
(`MULTICA_<NAME>_SECRET_KEY_PREVIOUS` + the `rekey_secrets` runbook); process
hardening and Helm `securityContext` ride along. Self-hosted default is
unchanged — no new variables set means plaintext, byte-identical behavior: the
encryption is opt-in, not a forced migration.

**Our gap (verified at effect/v4 `7f8b37ae` and dev `4c80d00c`):** the exact
field class Multica just sealed exists on our plane, plaintext end to end.
`McpServer` carries `command`, `args`, and `env: [{name, value}]`
(packages/agents/src/protocol.ts:51-64); `CreateAgent.mcpServers` accepts it
(protocol.ts:148-163); the store persists it as **plaintext JSON** —
`INSERT INTO agent(…mcp_servers…) VALUES (…${tx.json(input.mcpServers)}…)`
(store.ts:947-950); `AgentRow.mcpServers` returns it raw (store.ts:70, :185);
and the operator surface **echoes it on every read AND on create** —
`GET /orgs/:org/v1/agents` → `listAgents` (http.ts:186-190) and the 201 response
of `POST …/agents` both serialize the row including env values (the
no-secret-echo-on-write law, Plane #10302's class). **Corrected at triage**
(the report's "grep-verified zero AES/GCM/cipher/secretbox in code" was wrong at
the v4 head): `apps/toolgw/src/tool-approval.ts` — the spike lane (PR #244,
merged 2026-11-11 on effect/v4) — already carries a full AES-256-GCM envelope
implementation: `createCipheriv`/`createDecipheriv`, envelopes bound (AAD) to
the digest of the verified context + frozen identity, a versioned
`{"v":1,"alg":"aes-256-gcm",…}` shape, and a redacted `projection` view that
"must never contain args or secrets". In the production plane (packages/agents,
apps/stellarc-*) the only crypto is `Redacted` around DATABASE_URL config
(apps/stellarc-api/src/config.ts) and `redactRemote` for push URLs, and dev
carries no toolgw — the gap itself stands at both heads, and the correction
strengthens the brief: the in-tree envelope is the exact pattern to follow.
One counter-example keeps this honest: node tokens are already stored
hashed (`agent_node.token_hash`, store.ts:881/:910) — the plane knows how to do
credentials right; `mcp_servers` is the unseamed seam. And this is not
theoretical: BYO-agent means MCP-server credentials (GitHub PATs, Linear keys)
WILL be pasted into that column, on a self-hostable database, in a tracker whose
charter is being the inert control plane operators trust. The dispatch half is
already right: the node needs full values on claim (TaskDescriptor.mcpServers,
protocol.ts:394) over the authenticated node channel — that stays.

**Work (feature, no new deps — Node/Bun stdlib `node:crypto` AES-256-GCM):**

1. Seal at rest, opt-in by env key (Multica's default-unchanged shape): with no
   key configured, storage and behavior stay byte-identical (plaintext rows read
   and written as today — a self-hosted operator without secrets-at-rest needs
   gets exactly what they have). With `STELLARC_AGENT_SECRET_KEY` (or a
   key-file/KMS reference) set: writes seal the `mcp_servers` column
   (AES-256-GCM, random IV, versioned envelope `v1:<iv>:<ciphertext>` so
   rotation and format evolution are detectable per row); reads unseal for
   dispatch only.
2. **Never echo, regardless of encryption mode:** operator-facing responses
   (agent list, create, any future agent GET/PUT) mask `env` values — names
   kept, values replaced with a marker + a `redacted: true`-style flag on the
   server object. The full values exist only in the store, in the claim/start
   dispatch to the authenticated node, and in nothing else. A contract test
   asserts no operator response ever serializes an env value that was written
   (the audit-line test — Multica's redaction regression tests are the shape).
3. Rotation without downtime: a second env var accepting the PREVIOUS key;
   rows still under the old key unseal through it and re-seal lazily on next
   write (or via a one-shot `rekey` maintenance command, the `rekey_secrets`
   runbook shape). Invalid key material refuses startup in BOTH directions (a
   typo must not corrupt writes silently, and must not lock an operator out of
   a previously-open instance).
4. Charter note: ADR/D4 says the node owns the harness's credentials. The
   honest reading of today's schema: the plane is a credential STORE for
   MCP-server configs the operator typed into the agent definition — that
   needs the same at-rest law any secret store has; the harness's own runtime
   credentials (provider API keys) stay node-side, untouched by this brief.

*Regression plays (pre-registered):* (a) no key configured → existing rows read
and write byte-identical (the default-unchanged lock); (b) key configured →
`mcp_servers` on disk is ciphertext; claim/start still delivers full env values
to the node over the authenticated channel; (c) agent list/create responses
never contain an env VALUE (masked with names + flag); (d) previous-key
rotation: old-envelope rows unseal via the previous key and re-seal on write;
(e) garbage key material refuses startup with a named error.

### Proposal 3 — WATCH pre-registration: the automation-lane engine contract (Paseo @getpaseo/workflows)

**Precedent (verified this run):** Paseo #11141 (+9,306/−3, body fetched in
full) — `@getpaseo/workflows` Slice 1: a runtime-agnostic, subject-keyed
durable state-machine engine behind five narrow seams (`WorkflowStore`,
`AgentRunner`, `GateSink`, `WorkflowIntegration`, `Clock`), compiled from one
pure JSON IR that a TS DSL and YAML produce **byte-identically** (read-only
compilation of 19 real factory trigger YAMLs is a test), with statically
validated transition targets, terminal states, **bounded cycles** (`maxLoops` +
`on.max_loops_exceeded` — cycles are legal but must be declared bounded),
native **human gates** (choices + timeout), `sleep` + `tick()`, subject
**conflict policies** (ignore / cancel_previous / queue / signal), pause /
resume / cancel, and **auth leases revoked on every step exit or transition
into a wait/gate**. Integrations see only `IntegrationContext` — no database
handles, no engine internals. Zero-mock in-memory test kit ships in-package.
Not yet wired into their server/Hub; 0.1.0 independent semver.

**Why WATCH and never a dep:** Stellarc has no automation surface chartered
yet (grep: no workflow/trigger/automation concept in packages or apps at either
head). When one is — autopilots, triggers-on-event, scheduled runs are all in
the v2 conversation — this is the field's best-engineered contract to pre-register
against: engine behind narrow seams with the store injectable (our event log /
SQL store would be the `WorkflowStore`), one IR compiled from both a code DSL
and a declarative file (operators author YAML; agents author code — both
compile to the same journal), subject-keyed with EXPLICIT conflict policies
(two automations touching the same subject must declare ignore/cancel/queue/
signal — never implicit last-wins), bounded cycles declared at validation time,
human gates as first-class states with timeouts (the permission-park law,
applied to automation), and credentials as leases that revocations catch on
every exit path. Slice 1 shipping as a standalone package before any server
wiring is itself the discipline signal: the engine lands before the surface.

### Fold pack (no new Stellarc surface; acceptance lines folded into standing rows)

- **Paseo #11322 → the machine-scale content-bounds row (F-lane, briefed
  11-26):** the memory-side twin — never hold payload strings just to count
  them (the budget index held ~43 MB of a 281 MB heap purely to measure bytes);
  sizes come from an index without payloads (SQLite measures natively;
  IndexedDB records `payloadBytes`), eviction order and budget arithmetic
  unchanged; failing-first heap-snapshot regression locks. Acceptance line for
  our sync/replica lane: **the cache's byte-accounting never retains the
  payload.**
- **Paseo #11273 → the runner-honesty row (standing, P1 briefs 11-28):** a
  harness process that exits 0 with no work in flight is IDLE, not error —
  the next message spawns fresh and resumes; lost work is reported before the
  background inventory clears (a waiting parent sees the failure). Our
  `platform.harness_exited` mapping should distinguish clean-idle exits from
  crashes before the session-reuse lane opens.
- **Paseo #10915/#10917 → the same runner-honesty row:** resume re-applies the
  CURRENT system prompt and plugin instructions — a resumed session never
  carries stale config forward (our resumed-attempt config diff is the
  `config` item kind; the law: current config wins on resume).
- **Paseo #10655 → the approval-lifecycle / ask-surface ladder row:** CLI
  visibility into pending permission prompts of background agents (`permit ls`)
  — the park is inspectable from the operator's terminal, not only the UI.
- **Paseo #11329 → the process-honesty row:** a failing extension prompt must
  not take the daemon down (fault isolation between plugin/extension surface
  and host).
- **Paseo #10937 → the model-lane honesty line:** the UI shows the level the
  agent actually runs (`--effort=xhigh` displayed "Low" because the catalog
  lacked it) — displayed config must match running config; an unlisted value is
  shown, never silently coerced to the list's first option.
- **Multica #11791 → the actor-identity row (pre-registered shape):** a run's
  personal records accrue to the human who triggered it, not the runtime owner
  — `RequireTrigger`-style scoping for any future personal-record surface on
  our plane (saved views, pins), with liveness + membership rechecked at write.
- **Multica #11792 → the honesty-row pack:** every refusal explains itself —
  refused + why + what to do next; a refusal that fails silently is its own
  bug class (their lockout-guessing fix is the shape: a hostile input must not
  degrade a victim's experience invisibly).
- **Multica MUL-10311/MUL-10287/MUL-10286 → the explicit-ask / actor-role
  rows:** least-privilege runs (lowest role among everyone behind the run) and
  machine credentials refused on credential-shaped routes fold into the
  actor-class laws already pre-registered on 11-17/11-28.
- **OpenHands #20149 → the maintenance-honesty row:** the daily dated
  maintenance map continues — third consecutive day.

---

Verification appendix (fetched 2026-11-29 19:01Z, window 11-28T21:03Z→11-29T19:01Z):
GitHub API — getpaseo/paseo (meta 26,248★/pushed 11-29T18:39:20Z; releases
unchanged, v0.18.1 11-27T18:06:05Z newest; 33 window-precise merged PRs via the
search/issues API with `merged:>=`; PR bodies fetched in full for #11141, #11322,
#11284, #11273, #11281, #11266, #11265, #11287, #10723, #11238, #11336, #10937,
#8498, #11329, #10655, #10915, #10917), multica-ai/multica (meta 58,365★/pushed
11-29T11:07:36Z; v0.13.0 stands; 6 window PRs, bodies fetched in full for #11790,
#11791, #11792, #11782), OpenHands/OpenHands (meta 94,555★/pushed 11-29T14:37:56Z;
v1.46.0 stands; 2 window PRs read from the list), makeplane/plane (meta
63,393★/pushed 11-27T09:36:15Z unchanged; v1.5.1 stands; 0 window PRs,
search-verified), hcengineering/platform (meta 28,224★/pushed 11-09T14:14:12Z
frozen), Factory-AI/factory (meta 106★/pushed 11-20T07:57:01Z frozen). Changelog
sources: docs.devin.ai/release-notes/overview.md (277,516 bytes re-parsed; newest
entry heading November 27, 2026; RSS pubDates re-read — newest 11-28 03:12:04Z,
before window start), linear.app/changelog (rendered in a real browser; newest
Nov 12 — quiet day 17), cursor.com/changelog (rendered in a real browser; newest
Nov 6 — quiet day 24), github.blog feeds re-fetched with pubDates (newest Copilot
entry 11-25 22:18Z, general 11-25 16:40Z — nothing in window). Tooling note:
web_search/web_extract are dead on this profile (9router, no registered provider)
— all web reads above ran via curl and a real browser (browser_exec); GitHub via
`gh api`. **Live probe:** `effect@4.1.7` installed in an isolated scratch dir and
executed with Bun (`bun run probe.ts`): extra key on a Struct → ACCEPTED;
unknown enum value inside `Schema.Array` → whole message REJECTED ("Expected …
at [items][1][kind]"); missing key → REJECTED. Stellarc gaps at dev `4c80d00c`
and effect/v4 `7f8b37ae` (git grep, both heads): mcp_servers plaintext JSON
insert store.ts:948-950 + row mapper :185 + echo on agent list/create (http.ts
GET/POST agents routes); McpServer env schema protocol.ts:51-64; CreateAgent
mcpServers :148-163; TaskDescriptor.mcpServers :394; AES/GCM/cipher/secretbox —
zero hits in the production plane (Redacted config + redactRemote only; triage
correction: the report's original "zero code hits" was wrong at the v4 head —
the toolgw spike's approval envelopes, apps/toolgw/src/tool-approval.ts, PR #244
merged 2026-11-11, are the v4 tree's in-tree AES-256-GCM precedent); agent_node
token_hash
hashed (store.ts:881/:910). Items ingest: ITEM_KINDS closed literals
protocol.ts:36-49 (dev 172-182), Items schema :265-268 (dev 179-182), body()
decode → BadRequest http.ts:88-104, node onItems main.ts:149-151, PlaneError
throw main.ts:87-106, flush chain runner.ts:559-564. Workflow/automation surface:
zero concepts at either head. effect/v4 head `7f8b37ae` (unchanged), dev HEAD
`4c80d00c` (NEVR-837 #383).
