# Tool Gateway implementation slices (round 3)

Each slice is one builder-session-sized, independently reviewable increment. Every new or edited check is registered in `tools/spikes/auth-llmgw/split-checks.json`; this matters because `run-checks.sh` executes exactly the manifest entries and creates a fresh PostgreSQL cluster for entries marked `freshPostgresCluster` ([`run-checks.sh:1-5,21-42`](../../../tools/spikes/auth-llmgw/run-checks.sh#L1)). CI runs every manifest entry through that script at [`.github/workflows/ci.yml:46-64`](../../../.github/workflows/ci.yml#L46). `share-check.ts` currently exercises the Resend registry read and code mode but is not in the manifest; because S1b/S2a edit that surface, S1b first makes it self-bootstrapping and registers it as `share`.

Global constraints:

- streamable HTTP is the only MCP upstream transport in scope; no stdio, SSE, per-user OAuth, or runtime OpenAPI URL loading;
- operation grants extend the existing `operationScope` permission mechanism in `packages/core-auth/src/store.ts`; no new grant table;
- `tool-approval.ts` is not rewritten. The intended core edits are the narrow decision-authority/audit wiring, dispatch-run persistence hooks, and keyset queue pagination required by round 3; enqueue/claim/report/recover lifecycle structure stays as-is;
- `approved-write.ts` is not rewritten beyond generalizing the fixture boundary, wiring digest/signal behavior, and settling the dispatch run;
- checked-in integration modules are static data plus synchronous pure transforms/predicates. Credentials, network access, and upstream endpoints stay server-owned;
- PR #453 and PR #454 are already merged on `origin/effect/v4` (`4e52b889`): DELETE `/mcp` admission, live status reporting, and bare-function diagnosis are baseline, not new slice work (`origin/effect/v4:apps/stellarc-gateway/src/main.ts:847-868`, `origin/effect/v4:apps/toolgw/src/mcp.ts:293-307`, `origin/effect/v4:apps/toolgw/src/codemode.ts:218-263`).

## S1a — static integration contract, digest pinning, and static guard

**Goal:** introduce the trusted checked-in contract without changing the public MCP surface.

**Files:**

- `package.json` (promote already-locked `oxc-parser@0.160.0` to a direct root devDependency)
- `bun.lock` (workspace metadata only; no new dependency version)
- `apps/toolgw/src/openapi-operation.ts` (export-only reuse of its existing canonical JSON helper; no behavior change in this slice)
- `apps/toolgw/src/integration-types.ts` (new)
- `apps/toolgw/src/integrations/resend.ts` (new)
- `apps/toolgw/src/integrations/helpers/*` (only if needed)
- `apps/toolgw/src/integration-registry.ts` (new pure registry/digest module)
- `apps/toolgw/src/integration-digests.gen.ts` (new checked-in digest manifest)
- `apps/toolgw/src/integration-registry-check.ts` (new blocking check)
- `tools/spikes/auth-llmgw/split-checks.json` (register `integration-registry`)

**Build:**

1. Define the round-3 minimum types: `Integration`, statically discriminated `IntegrationOperation`, `ConnectionBinding`, streamable-HTTP MCP/API transport shapes, and `EffectClass` reused from [`openapi-operation.ts:5-9`](../../../apps/toolgw/src/openapi-operation.ts#L5). No connection object inside `Integration`; no stdio/SSE/OAuth/runtime-OpenAPI fields.
2. Make transport descriptors static fields. API operations carry `kind`, `method`, `pathTemplate`, `path`, `query`, and `body` data compiling directly into the existing `OperationPlan` shape at [`openapi-operation.ts:11-22`](../../../apps/toolgw/src/openapi-operation.ts#L11). MCP operations carry static `upstreamTool` and `upstreamToolDigest`; there is no runtime `plan(input)` closure in either kind. Only pure synchronous `transformInput`, `transformResponse`, and tighten-only `approval` functions remain.
3. Port the existing Resend list-domains operation into `integrations/resend.ts` as a pure static definition. The current runtime fixture is env-bound in [`integrations.ts:18-32`](../../../apps/toolgw/src/integrations.ts#L18) and derives its scope binding in [`integrations.ts:34-42`](../../../apps/toolgw/src/integrations.ts#L34).
4. Implement `definitionRevision = sha256(canonicalJson({descriptor, schemas, codeDigest}))`, reusing the existing canonicalization helper rather than a second ordering implementation (the helper currently lives unexported in `openapi-operation.ts`; S1a may export it without changing behavior). Normalize Zod schemas to JSON Schema in the same direction as [`openapi-operation.ts:261`](../../../apps/toolgw/src/openapi-operation.ts#L261). `descriptor` includes the static transport fields; `codeDigest` is a checked-in manifest literal over sorted `(repoRelativePath, sha256(sourceBytes))` entries for the integration module and every transitive `./helpers/*` value import. The manifest itself is excluded from the executable closure to avoid self-reference.
5. Implement `integration-registry-check.ts` with `oxc-parser`. Do not use the TypeScript compiler API: the root pins native `typescript@7.0.2` at [`package.json:80-95`](../../../package.json#L80), whose lock entry contains platform native binaries and a `tsc` bin rather than a JS compiler API ([`bun.lock:2257`](../../../bun.lock#L2257)); `oxc-parser@0.160.0` is already locked at [`bun.lock:1985`](../../../bun.lock#L1985). If the parser package/native binding cannot load, the parser API is absent, or a guarded file cannot parse, the check fails closed nonzero before accepting the registry; no regex or warning-only fallback.
6. Guard import closure exactly: `../integration-types` is `import type` only; value imports are limited to `zod` and path-normalized relative specifiers confined to `apps/toolgw/src/integrations/helpers/` (`./helpers/...` from integration modules and confined relative specifiers inside the helper tree); every helper is recursively guarded and hashed. Ban dynamic `ImportExpression`, `export ... from` / `export * from` with a module specifier, traversal or symlink escapes, sibling integration imports, bare host modules, and value imports from `../integration-types`.
7. Replace identifier blocklisting with a free-value-identifier allowlist (type positions are erased): local bindings, allowed imports, and the fixed positive built-ins enumerated in design §6.2 only. Ban `.constructor`, `.prototype`, `.__proto__` member access, every computed `MemberExpression` whatever its object node is, dangerous computed keys (including all computed keys and those three names inside `ObjectPattern` destructuring), `TSImportEqualsDeclaration` and any import or export node not on the allowlist (fail closed), async/Promise syntax in transforms/predicates, generators, mutable module state (including hidden mutation of module-level `const` objects through member assignment or mutating member calls such as `push`, `set`, `add`), non-declarative top-level calls including module-level `new` expressions, duplicate operation names, unsupported transport/effect values, invalid static transport fields, and stale/missing `codeDigest`.
8. Recursively freeze registered integration definitions before use. Runtime invocation of `transformInput`, `transformResponse`, or `approval` rejects a thenable result (`typeof result?.then === "function"`) as a definition integrity failure rather than awaiting it.
9. Add manifest entry `{ "id": "integration-registry", "path": "apps/toolgw/src/integration-registry-check.ts", "freshPostgresCluster": false }`.

**Done proof:** the new check is executable through `run-checks.sh integration-registry`; it fails on seeded violations in test fixtures or negative cases (including forbidden imports, constructor/prototype access, dynamic import, export-from, mutable shared state, disallowed free identifiers, missing helper digest coverage, and parser-unavailable fail-closed behavior where simulated), and passes the real Resend module. No runtime route depends on the registry yet.

## S1b — multi-operation grants, visibility, session/401 surface, and share-check migration

**Goal:** make registry-derived operation grants enforceable for static and issuer principals while keeping the current read-only fixture surface behaviorally equivalent.

**Files:**

- `packages/core-auth/src/store.ts`
- `apps/stellarc-gateway/src/main.ts`
- `apps/toolgw/src/mcp.ts`
- `apps/toolgw/src/integrations.ts` or its thin compatibility wrapper
- `apps/stellarc-gateway/src/console.html`
- `apps/stellarc-gateway/src/console.js`
- `apps/stellarc-gateway/src/http-check.ts`
- `apps/stellarc-gateway/src/share-check.ts`
- `apps/toolgw/src/approved-write-check.ts` (its `gatewayStore(sql, undefined, { org, scope })` call at [`approved-write-check.ts:104`](../../../apps/toolgw/src/approved-write-check.ts#L104) is updated to the new signature)
- `tools/spikes/auth-llmgw/split-checks.json`

**Build:**

1. Generalize `createAgent` from one `operationScope` to a bounded org-keyed set of exact operation scopes supplied by the host (no app-registry import into core). Today it whitelists only the single `.scope` value plus `llm:stream`/`mcp:status` ([`store.ts:229-247`](../../../packages/core-auth/src/store.ts#L229)). Store grants in the existing `gw_principal.permissions`; do not create a grant table.
2. Grant strings remain revision/binding bound: `mcp:<definitionRevision>:<sha256(canonicalJson([org,connectionId,integrationId,operation,bindingDigest]))>`. A definition edit therefore revokes until a human re-grants.
3. `/manage/agents` may mint exact operation grants only for operations visible in the caller's org. The console currently has only the two broad checkboxes (`origin/effect/v4:apps/stellarc-gateway/src/console.js:122-130`); replace/extend it with explicit registry-derived operation choices. No wildcard operation permission. `approvals:accept` is not part of this slice; S2b adds it as a separate explicit action.
4. `stellarc-auth` issuer-synced principals use the same exact operation permission strings after issuer-token normalization keeps only `gateway:` permissions and strips the prefix. Existing `manage` stripping stays unchanged at [`issuer-tokens.ts:379-386`](../../../apps/stellarc-gateway/src/issuer-tokens.ts#L379) and [`store.ts:296-324`](../../../packages/core-auth/src/store.ts#L296); S2b adds `approvals:accept` to both filters in the same slice that introduces that action. Delegation remains unable to use tool operations because delegate tokens are restricted to `llm:stream`/`mcp:status` ([`store.ts:380-391`](../../../packages/core-auth/src/store.ts#L380)) and integration visibility rejects delegated callers (`origin/effect/v4:apps/stellarc-gateway/src/main.ts:853-857`).
5. Drive MCP visibility from the registry while preserving current behavior: integration operations without an org binding are absent from discovery, and ungranted callers cannot see or call the Resend operation. The existing server-side visibility hook is at `origin/effect/v4:apps/toolgw/src/mcp.ts:32-37`.
6. Implement `elicitation_mode` validation: absent, `default`, or `browser` accepted; duplicate/model/native/automatic/unknown values are HTTP 400.
7. Implement authentication discovery split: when `stellarc-auth` is configured serve `GET /.well-known/oauth-protected-resource/mcp` and include `resource_metadata` in 401; otherwise no metadata endpoint and a plain `WWW-Authenticate: Bearer realm="stellarc-gateway"` challenge.
8. Keep the PR-#453 DELETE behavior and add explicit proof for POST session reuse, successful DELETE termination, cross-binding session 404, and GET 405 (no server-initiated stream because subscriptions are disabled). Configure the same four protocol versions Executor v2 serves in browser mode (`2026-07-28`, `2025-11-25`, `2025-06-18`, `2025-03-26`) rather than the current two at `origin/effect/v4:apps/toolgw/src/mcp.ts:273-280`.
9. Update `share-check.ts` for registry-derived scopes while preserving its existing security assertions around secret custody, visibility, dispatch recheck, and code-mode composition (`origin/effect/v4:apps/stellarc-gateway/src/share-check.ts:549-677`).
10. Before registering `share`, convert `share-check.ts` to self-bootstrap from the blank-cluster environment supplied by `run-checks.sh`: read `SPIKE_OWNER_DSN` and `SPIKE_RUNTIME_DSN`, apply the gateway schema **plus the `gw_model_share` DDL and exact runtime grants mirrored from [`migrate.ts:82-96`](../../../packages/core-auth/src/migrate.ts#L82)**, run auth migrations, bootstrap operators, create the runtime role, and grant the same core table privileges in the style of `origin/effect/v4:apps/stellarc-gateway/src/http-check.ts:18-55`. It must not require pre-set `GATEWAY_OWNER_DATABASE_URL`, `GATEWAY_DATABASE_URL`, `GATEWAY_OIDC_SECRET`, `GATEWAY_AUTH_SECRET`, or a pre-migrated database, because the runner supplies only the two SPIKE DSNs at [`run-checks.sh:25-35`](../../../tools/spikes/auth-llmgw/run-checks.sh#L25). In particular, the interior sites at `origin/effect/v4:apps/stellarc-gateway/src/share-check.ts:155` (reads `GATEWAY_DATABASE_URL`) and `:285`, `:313`, `:327` (hardcode the role `stellarc_gateway_runtime`) switch to `SPIKE_RUNTIME_DSN` and the role named by that DSN (`gateway_runtime`).
11. Register edited/new manifest entries: `http` remains registered; add exactly `{ "id": "share", "path": "apps/stellarc-gateway/src/share-check.ts", "freshPostgresCluster": true }` because it is now an edited check exercising the changed surface. The runner already applies its default 300-second floor at [`run-checks.sh:40-41`](../../../tools/spikes/auth-llmgw/run-checks.sh#L40).

**Done proof:** `run-checks.sh store http share approved-write` passes on fresh clusters; the existing `approved-write` check still passes with the updated `gatewayStore` signature; ungranted callers see no operation, exact grants work for multiple operations, old single-operation fixture behavior still passes, issuer-derived `manage` cannot persist, and the RFC9728/static-key modes are both covered.

## S2a — v2 read surface: skills, search, describe, call, and structured results

**Goal:** add the Executor-v2 read/discovery surface without write approval behavior.

**Files:**

- `apps/toolgw/src/tool-surface.ts` (new)
- `apps/toolgw/src/tool-surface-check.ts` (new)
- `apps/toolgw/src/mcp.ts`
- `apps/toolgw/src/codemode.ts` only for registry-driven discovery glue, not codemode parser work
- `apps/stellarc-gateway/src/share-check.ts`
- `apps/stellarc-gateway/src/http-check.ts`
- `apps/stellarc-gateway/src/issuer-token-check.ts`
- `tools/spikes/auth-llmgw/split-checks.json` (register `tool-surface`)

**Build:**

1. Implement meta-tools `skills`, `search`, `describe`, `call`, and keep existing `execute`; `resume` arrives in S2b. Browser-mode Executor v2 lists these six entries ([`tools.ts:38-45`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/mcp/src/contracts/tools.ts#L38)).
2. `skills` is intentionally narrow: `{}` lists the single Stellarc entry skill and `{app:"stellarc",name:"stellarc"}` reads it; file/version/revision/account navigation is rejected with a clear invalid-input error.
3. Implement exact `search`/`describe`/`call` shapes: search `{query?,namespace?,limit?,offset?}` → `items/namespaces/remaining/next`; describe `{paths}` → `items/namespaces/missing`; call `{calls}` as either one `{path,input}` object or a non-empty array of such entries. These shapes are specified in matrix row 7 and Executor [`execute.ts:290-356`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/mcp/src/contracts/execute.ts#L290).
4. Remove direct integration tools from `tools/list`; operations are reached through `call` and code mode. Keep `stellarc.status` as the single host built-in diagnostic operation at `tools.stellarc.status` (not an Integration, no binding/revision grant, authorized by `mcp:status`), not a direct top-level tool. This deliberately breaks old callers of `stellarc_status` and `resend_list_domains`, so update the existing checks in the same slice rather than leaving CI red.
5. Use one registry projection for direct MCP and in-program discovery. Stellarc's existing in-program search prelude is at `origin/effect/v4:apps/toolgw/src/codemode.ts:59-72`.
6. Implement the fixed registry invocation pipeline from design §1.2: public input validation, pure input transform, transport-argument validation, server-owned execution, reflected-secret refusal before response transform (including resolved credential/header values on mirrored MCP results), pure response transform, then public output-schema validation. Return both text JSON and `structuredContent`, following Executor's media behavior at [`media.ts:162-166`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/mcp/src/contracts/media.ts#L162). Apply readonly/destructive annotations as in matrix row 4.
7. Read operations may dispatch through `call`; operations requiring approval return a stable unsupported/approval-not-enabled error until S2b, never execute.
8. Update `share-check.ts` from direct-tool names to meta-tool calls.
9. Update `apps/stellarc-gateway/src/http-check.ts` and `apps/stellarc-gateway/src/issuer-token-check.ts` in the same slice: both currently invoke or assert direct `stellarc_status`/integration tool names (`origin/effect/v4:apps/stellarc-gateway/src/http-check.ts:404,409,529,536,576,583,631,732,769,776,799`, `origin/effect/v4:apps/stellarc-gateway/src/issuer-token-check.ts:1067,3662,3791`). Their assertions must use the new meta-tool/registry surface before this slice is Done.
10. Add `tool-surface-check.ts` and register exactly `{ "id": "tool-surface", "path": "apps/toolgw/src/tool-surface-check.ts", "freshPostgresCluster": true }` because grant/visibility proof uses the store.

**Done proof:** `run-checks.sh tool-surface http gateway-issuer-tokens share` passes; snapshot proves exact intermediate/final `tools/list`, schema shapes, structuredContent equality with text JSON, hidden integration operations for ungranted callers (with the `mcp:status`-authorized host diagnostic explicitly visible), full signatures from `describe` without silent truncation, and no stale direct `stellarc_status`/`resend_list_domains` call sites in the registered checks.

## S2b — durable approvals, decision routes, resume, digest, and run-lifecycle fix

**Goal:** make approval-gated operations safe and operable before any code-mode approval surface.

**Files:**

- `packages/core-auth/src/tool-approval-schema.ts` (new, or equivalent inline DDL in `migrate.ts`)
- `packages/core-auth/src/migrate.ts`
- `packages/core-auth/src/store.ts` (only transaction-scoped authority/dispatch-run helper wiring)
- `apps/stellarc-gateway/src/issuer-tokens.ts` (confirm/complete `approvals:accept` stripping)
- `apps/toolgw/src/tool-approval.ts` (targeted decision authority/audit, dispatch run id, keyset pagination only)
- `apps/toolgw/src/approved-write.ts`
- `apps/toolgw/src/openapi-operation.ts`
- `apps/toolgw/src/mcp.ts`
- `apps/toolgw/src/tool-surface.ts`
- `apps/toolgw/src/integrations/write-fixture.ts` (new; non-production-only approval fixture)
- `apps/toolgw/src/integration-registry.ts` and `apps/toolgw/src/integration-digests.gen.ts` (register the fixture operation and its digest)
- `apps/stellarc-gateway/src/main.ts`
- `apps/stellarc-gateway/src/console.html`
- `apps/stellarc-gateway/src/console.js`
- `apps/toolgw/src/tool-approval-check.ts`
- `apps/toolgw/src/approved-write-check.ts`
- `apps/stellarc-gateway/src/http-check.ts` or a small new approval-route check if less invasive
- `tools/spikes/auth-llmgw/split-checks.json`

**Build:**

1. Move/own `toolApprovalSchema` DDL in `packages/core-auth`; do not import it into `migrate.ts` from `apps/toolgw`, because `tool-approval.ts` already value-imports core store code at [`tool-approval.ts:7-10`](../../../apps/toolgw/src/tool-approval.ts#L7) and a core-to-app import would create a layering cycle. Follow the local `gw_model_share` migration pattern at [`migrate.ts:82-96`](../../../packages/core-auth/src/migrate.ts#L82). Apply the table and `GRANT SELECT,INSERT,UPDATE ON gw_tool_approval` to the exact runtime role. Do not add a tool-grant table.
2. Add nullable `dispatch_run_id text` to the DDL, plus `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` for existing installations, and `CREATE INDEX IF NOT EXISTS gw_tool_approval_run_id ON gw_tool_approval(run_id)`.
3. Provision `GATEWAY_APPROVAL_KEY`: canonical standard base64 decoding to exactly 32 bytes. Startup fails closed when approval-gated operations are configured/enabled and the variable is missing or malformed. The core already requires exactly 32 key bytes at [`tool-approval.ts:150-153`](../../../apps/toolgw/src/tool-approval.ts#L150); fixture bytes such as [`tool-approval-check.ts:16-18`](../../../apps/toolgw/src/tool-approval-check.ts#L16) remain test-only.
4. Add the static `write_fixture.create` operation from design §1.7 and register it only when an explicitly configured non-production fixture binding exists. Generalize `approved-write.ts` away from its fixture-only admission: it currently hard-rejects non-loopback/non-POST and hardcodes fixture bounds ([`approved-write.ts:40-52`](../../../apps/toolgw/src/approved-write.ts#L40), [`approved-write.ts:116-120`](../../../apps/toolgw/src/approved-write.ts#L116)). Keep the 2 KiB/5 s style bounds configurable per operation. Its post-dispatch path uses the same reflected-secret refusal, response transform, and output validation pipeline as reads; any such failure after a mutation was dispatched reports `outcome_unknown`, never a deterministic failure.
5. Canonicalize approval request digests in `openapi-operation.ts`: replace the current `digest(JSON.stringify([url.href, body ?? null]))` at [`openapi-operation.ts:392`](../../../apps/toolgw/src/openapi-operation.ts#L392) with `sha256(canonicalJson([method, origin, pathname, sortedQuery, body]))`, where `sortedQuery` is the `[name,value]` entry array sorted by name then value with deterministic string ordering (duplicates preserved) and `body` is the schema-parsed JSON value or `null`. In the same edit, `executeWithDeferredArgs` admits a deferred invocation when the compiled plan sets `mayRequireApproval: true` (an operation that defines `approval`), instead of the current `requiresApproval`-only check at [`openapi-operation.ts:519-522`](../../../apps/toolgw/src/openapi-operation.ts#L519), so an approved tightened read can be resumed instead of failing with `503 write_unavailable`; S1a registration refuses `approval` until this lands.
6. Separate enqueue and dispatch runs exactly as in design §4.7: finish the enqueue run completed after `approvals.enqueue` commits; retain its ID in `gw_tool_approval.run_id` as provenance; inside the claim transaction validate frozen identity and live authority before the winner without relying on the completed enqueue run as a dispatchable run; only after exactly one winner invoke the narrow `onWin(tx,row)` boundary, creating the dispatch `gw_run` through a transaction-scoped store helper with the server-derived operation action and fresh resume request/trace, and persist `dispatch_run_id` in the same commit. The helper preserves run admission audit/capacity/backlog invariants without a nested transaction or second delegation spend. Refused, expired, and losing claims create no dispatch run. If dispatch admission fails, the whole claim transaction rolls back and the row remains approved/unclaimed; retry is safe because no payload was dispatched.
7. Carry `dispatch_run_id` in claim/report/recover audits. `recover()` persists terminal choice `interrupted` through a transaction-scoped core-store helper in the same outcome-unknown transaction and then finishes the dispatch run interrupted (with crash recovery through the existing terminal-choice path); `report()` also persists the corresponding dispatch-run terminal choice in its transaction (`completed`/`failed` for deterministic reports, `interrupted` for outcome-unknown), so a post-report crash cannot become a false lease-expiry interruption; `approved-write.ts` settles the dispatch run in a `finally` even when `report()` throws `409 not_reportable`, using `completed`/`failed` only for committed deterministic reports and `interrupted` for outcome-unknown or any report failure. The current skip-prone ordering is at [`approved-write.ts:242-250`](../../../apps/toolgw/src/approved-write.ts#L242).
8. Never register a committed enqueue run for MCP abort cleanup. Thread the MCP caller signal into the write-resume invocation only as a pre-claim input to the deferred `source.input` closure (including issuer re-admission and post-claim-await checks before returning args); do not pass the caller signal as the `executeWithDeferredArgs` caller signal controlling post-claim fetch. The executor currently links that argument to the fetch controller at [`openapi-operation.ts:452-462`](../../../apps/toolgw/src/openapi-operation.ts#L452) and [`openapi-operation.ts:552-560`](../../../apps/toolgw/src/openapi-operation.ts#L552). After claim commit, disconnect cannot silently stop dispatch; timeout/crash resolves as explicit `outcome-unknown`.
9. Wire approval maintenance into the existing 5-second loop (`origin/effect/v4:apps/stellarc-gateway/src/main.ts:311-320`): first reconcile any still-running enqueue run whose approval row is committed (finish it completed; no external effect was possible), then run `approvals.recover()` and the existing `store.recover()`. The core already implements proof-first expiry and stale-dispatch recovery at [`tool-approval.ts:584-624`](../../../apps/toolgw/src/tool-approval.ts#L584).
10. Add browser management routes: redacted `GET /manage/approvals`, redacted `GET /manage/approvals/:id`, and exact-Origin browser `POST /manage/approvals/:id/decide` for local-human accept/decline/operator-cancel. The existing manage POST boundary is `origin/effect/v4:apps/stellarc-gateway/src/main.ts:750-767`, and the browser helper rejects bad Origin before session authentication at `origin/effect/v4:apps/stellarc-gateway/src/main.ts:412-418`. Add the small console approvals section and return `approvalUrl` in pending results. No bearer/machine branch is accepted beneath `/manage/`.
11. Add dedicated bearer-only `POST /v1/approvals/:id/decide` outside `/manage/` for machine `{action:"cancel"}` and Terminus-style `{action:"accept"}`. Extend the current route gate at `origin/effect/v4:apps/stellarc-gateway/src/main.ts:771-790` so this path is admitted before the generic `/v1` 404, while all `/manage/*` POSTs remain browser-only. Reject any Cookie header, reject `x-stellarc-delegation`, reject machine decline, require Bearer, and admit issuer-token-shaped credentials only through `issuer.admit` using the live pattern at `origin/effect/v4:apps/stellarc-gateway/src/main.ts:791-829`. Authenticate without opening a run (`admit=false`): cancel uses ordinary `mcp:status` caller authentication; accept uses `approvals:accept` as an admission precheck. Final authority is still only in `decide()`.
12. Change `decide()` narrowly: accept an explicit browser/machine channel; under the approval row lock select the decider `kind,origin,permissions`; enforce browser-local-human accept/decline/operator-cancel, machine cancel only while pending with `row.actor` equal to the authenticated principal and `row.subject` equal to the authenticated subject, and machine local-agent accept only when `kind='agent'`, `origin='local'`, permissions contain exact `approvals:accept`, actor and subject are the decider, and delegation is null. Record `{decider,deciderKind:"human"|"agent"}` in attempt and terminal audits. Update `tool-approval-check.ts` assertions that currently expect `payload.human` at [`tool-approval-check.ts:395-397`](../../../apps/toolgw/src/tool-approval-check.ts#L395) and [`tool-approval-check.ts:1256-1260`](../../../apps/toolgw/src/tool-approval-check.ts#L1256).
13. Extend the local agent action whitelist/console with separate explicit `approvals:accept`. Confirm issuer normalization strips it both in `issuer-tokens.ts` and in the store derivation so it can only be a direct human-granted local principal permission. Delegated callers never receive it.
14. Update `approvals.queue()` to `(created_at,id)` keyset pagination: `ORDER BY created_at DESC, id DESC`, opaque cursor pair, and descending tuple predicate. The current created-at-only cursor is at [`tool-approval.ts:627-650`](../../../apps/toolgw/src/tool-approval.ts#L627) and is explicitly called out as incomplete by [`tool-approval-check.ts:1315-1318`](../../../apps/toolgw/src/tool-approval-check.ts#L1315).
15. Add MCP `resume` with input exactly `{requestId}` and outcomes pending/denied/cancelled/expired-as-unavailable/busy/non-enumerating-unavailable/explicit outcome-unknown. Cross-session resume by the same caller is allowed by design decision; another principal is not.
16. Reconcile F1–F3. The production source already contains the committed-refusal expiry pattern in decide ([`tool-approval.ts:375-412`](../../../apps/toolgw/src/tool-approval.ts#L375)), proof-first recovery transitions ([`tool-approval.ts:584-624`](../../../apps/toolgw/src/tool-approval.ts#L584)), and claim-owner validation before same-outcome no-op ([`tool-approval.ts:563-567`](../../../apps/toolgw/src/tool-approval.ts#L563)). The builder must run/update `tool-approval-check.ts`, remove stale “expected RED” comments if green, and remove `openDefects: ["F1","F2","F3"]` from the `approval` entry in `split-checks.json`; if the check is still red, fix production rather than weakening the check.
17. Register any new approval-route check. Existing `approval` and `approved-write` entries remain registered and must pass without open-defect labels.

**Done proof:** `run-checks.sh store approval approved-write http` plus any new approval-route check passes. Fresh-cluster proof shows enqueue pending holds no active run after commit, terminal backlog is not triggered by a 15-minute pending approval, no dispatch run exists after F1 claim refusal/expiry, crash/lease expiry becomes outcome-unknown and settles `dispatch_run_id` interrupted, a crash after a committed deterministic report cannot become a lease-expiry false interruption, post-recovery `report()` 409 still settles the dispatch run, single-winner claim is preserved, canonical digests are stable across key/query order, caller disconnect after claim does not abort fetch, browser human decision works, bearer is rejected on `/manage/`, Cookie/delegation/machine-decline are rejected on `/v1/approvals/:id/decide`, unauthorized/self accept fails, explicit Terminus-style accept succeeds only under all opt-in predicates, issuer-supplied `approvals:accept` cannot persist, queue pages do not skip tied timestamps, and resume returns the exact wire outcomes.

## S3 — first mirrored MCP upstream over streamable HTTP

**Goal:** mount one real org-owned static-bearer MCP upstream through the existing guarded client.

**Files:**

- `apps/toolgw/src/integrations/vantage.ts` (or the owner-selected org-upstream module)
- `apps/toolgw/src/integration-registry.ts`
- `apps/toolgw/src/integration-digests.gen.ts`
- `apps/toolgw/src/remote-mcp.ts` only for wiring-required fixes, not new transports
- `apps/toolgw/src/mcp.ts` / `apps/toolgw/src/tool-surface.ts` wiring
- `apps/toolgw/src/remote-mcp-check.ts`
- `apps/toolgw/src/integration-registry-check.ts` fixtures if schema pinning needs coverage
- `tools/spikes/auth-llmgw/split-checks.json` only if a new check file is added

**Build:**

1. Use the owner's existing Vantage class of upstream as the first candidate because the inventory records a Vantage MCP/header-auth connection whose current credential is expired ([`stellarc-tools-replacement-r1.md:22-27`](../../../docs/spikes/stellarc-tools-replacement-r1.md#L22)). The actual endpoint URL and refreshed org-owned static bearer are operator configuration in a `ConnectionBinding`, never checked-in secrets.
2. Reuse `connectRemoteMcp` as-is where possible: streamable HTTP only, protocol pinned, HTTPS-or-loopback, no redirects, server-owned URL/headers ([`remote-mcp.ts:13-24`](../../../apps/toolgw/src/remote-mcp.ts#L13), [`remote-mcp.ts:127-168`](../../../apps/toolgw/src/remote-mcp.ts#L127)).
3. Capture the exact upstream tool offline and check in static `upstreamTool` plus `upstreamToolDigest = sha256(canonicalJson([name,inputSchema,outputSchema ?? null,annotations ?? null]))`. This matches Executor's four-field remote-tool revision input at [`RemoteMcp.ts:832-840`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/apps-next/src/RemoteMcp.ts#L832).
4. Startup reads those static fields, performs upstream `tools/list`, and marks the operation unavailable on drift; direct list/dispatch performs the same comparison and refuses drift. Do not mutate the definition revision at runtime.
5. Expose only explicitly mirrored operations. No whole-server pass-through and no automatic upstream tool inventory exposure.
6. Prove no secret/header material appears in search/describe/call output, errors, audit projections, or approval projections, including a fixture upstream that reflects the configured bearer value.

**Done proof:** fixture upstream over streamable HTTP proves list/call, four-field drift refusal (including output-schema and annotations-only drift), no redirect, endpoint custody, caller grant filtering, and failure opacity. Live connection remains S5.

## S4 — approval-gated operations inside code mode

**Goal:** expose the already-working direct approval flow inside `execute` without weakening cancellation or result accounting.

**Files:**

- `apps/toolgw/src/codemode.ts`
- `apps/toolgw/src/mcp.ts`
- `apps/toolgw/src/tool-surface.ts`
- `apps/toolgw/src/codemode-check.ts` or a new focused check if smaller
- `apps/stellarc-gateway/src/share-check.ts`
- `tools/spikes/auth-llmgw/split-checks.json` if a new check file is added

**Baseline:** PR #454 is merged in `origin/effect/v4` (`4e52b889`). Bare-function programs already fail with `program_is_a_function` at `origin/effect/v4:apps/toolgw/src/codemode.ts:218-263`; this slice does not redo parser work, but its checks must not regress that behavior.

**Build:**

1. Registry operations appear under `tools.<integration>.<operation>` with identical signatures/grants in direct `call` and code mode.
2. A write call sets a synchronous per-program `writePending` latch in `codemode.ts` on entry, before `approvedWrite.request()` is called, and any second write in the same program is refused with a typed error before it can enqueue. Without the latch, `Promise.all` over two writes (allowed by `concurrentCalls: 4` at `origin/effect/v4:apps/toolgw/src/codemode.ts:32`) would enter both `request()` calls before the first settles and terminates the program, stranding the second `requestId`. The first write enqueues, records the operation in internal tool-call accounting as awaiting approval, and then terminates the current program with the same top-level pending object shape as direct `call`, including `requestId`, `approvalUrl`, expiry, and redacted invocation. The rest of that program is not run and is not resumed later; after the write completes, the caller must inspect state and start a new program if more work is still needed. Program instructions must say this explicitly.
3. There is no in-program `tools.resume` in round 3. Direct MCP `resume({requestId})` is the primary and only write-resume path; it uses the server-side claim path and accepts no decision or arguments.
4. Record the write operation's actual scope in the internal tool-call accounting and apply the appropriate recheck before releasing the pending projection. The later claim transaction independently re-verifies live authority and the dispatch run carries the operation scope. Sibling read scopes are still rechecked before releasing values read under them.
5. Because the write terminates the program immediately after enqueue, later program failures cannot orphan the requestId. If enqueue itself or result serialization fails, no approval row may be left without either a visible requestId or a compensating terminal audit/run outcome.
6. Abort semantics follow S2b: caller/program signal can stop waiting before claim commit, but cannot silently cancel committed dispatch. Outcome uncertainty is explicit.

**Done proof:** composed read→write→resume fixture proves one external effect, correct enqueue/dispatch run accounting, no duplicate dispatch across racing resumes, explicit busy/outcome-unknown behavior, preservation of the requestId in the terminal pending result, bare-function behavior still fails closed, and proof that program text after the write is not executed or later resumed.

## S5 — live proof and client migration

**Goal:** prove the replacement from the operator-visible client surface, not just fixture checks.

**Prerequisites:** S1a–S4 deployed; operator-approved nonprod HTTPS write sink bound to `write_fixture.create`; refreshed org-owned static bearer for the first MCP upstream; production approval key configured; Hermes/T3 client config change window; deployed build includes `origin/effect/v4` `4e52b889` or later.

**Proof script:**

1. Deploy migration and runtime grants; verify approval table privileges, `dispatch_run_id`, `gw_tool_approval(run_id)` index, and key configuration without printing secrets.
2. Configure one `ConnectionBinding` for Resend and one for the org-owned streamable-HTTP MCP upstream.
3. Create a static agent through `/manage/agents` with exact operation grants; capture that an ungranted agent cannot see the operations.
4. From Hermes or a faithful MCP client harness, connect to `/mcp?elicitation_mode=browser` using the Stellarc credential.
5. Prove initialize negotiation, session reuse, DELETE session termination, exact `tools/list`, `skills`, `search`, `describe`, `call` read for Resend, and mirrored MCP read.
6. Trigger `write_fixture.create` against the non-production HTTPS sink. Capture the `approval-required` result and `approvalUrl`; open the browser decision route as the human; accept; resume with `{requestId}` only; capture exactly one provider-side effect.
7. Repeat decline, browser operator cancel, machine owning-caller cancel on `/v1/approvals/:id/decide`, expiry (shortened test TTL or fixture time where possible), and crash/lease-loss drill; capture denied/cancelled/unavailable/outcome-unknown respectively. Prove Cookie or delegation on the machine route and Bearer on the browser route are rejected.
8. If the Terminus workflow is activated, have a human grant `approvals:accept` directly to the local static agent, prove issuer-supplied permission cannot mint it, and capture `{decider,deciderKind:"agent"}` audit for the exact self-owned approval; otherwise leave the permission ungranted and prove accept fails.
9. Prove old Executor v1 input/address forms are rejected with clear errors rather than silently translated.
10. Re-point the owner's Hermes executor MCP entry to Stellarc `/mcp?elicitation_mode=browser`; record the exact credential type, URL, and client version. Capture removal/retirement of the old v1 Executor entry as activation evidence.
11. Produce redacted logs/audit rows showing actor, operation, definition revision, decision identity/kind, enqueue provenance run, `dispatch_run_id`, and terminal outcome. No secrets, upstream authorization headers, or full provider payloads in the proof.

**Exit criteria:** live proof passes end-to-end; the accepted happy-path write has exactly one provider-side mutation and no drill duplicates or replays a mutation; no terminal backlog; no active run held by a pending approval; no orphaned dispatch run after crash drills; operator can find and decide approvals in the console; rollback means reverting Hermes/T3 to the old endpoint without having approved writes auto-replay.

## Later (explicitly not in S1–S5)

- stdio or SSE MCP upstream transports;
- per-user OAuth upstream connections and account selection;
- runtime OpenAPI URL ingestion;
- delegated tool-operation authority;
- generalized GraphQL upstreams;
- dynamic plugins or third-party integration loading;
- full Executor skill ecosystem beyond the static Stellarc entry skill;
- automatic retry/redrive after `outcome_unknown`.
