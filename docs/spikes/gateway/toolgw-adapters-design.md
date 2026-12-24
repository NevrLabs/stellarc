# Tool Gateway Adapter Design (round 3)

## Round disposition

| finding | disposition | where closed |
|---|---|---|
| M1–M7 — round-1 must-fix findings | CLOSED | M1 authority in §4.1–§4.5; M2 lifecycle in §4.7–§4.8; M3 pinning in §2.1–§2.2 and §6; M4 contract/boundaries in §1–§2; M5 parity in §5 and `executor-parity-matrix.md`; M6 static boundary in §6; M7 buildable order in `toolgw-slices.md` S1a–S5. Round-2 partials are closed by the M8–M14 rows below. |
| S1 — transport and OAuth scope speculative | CLOSED | §1.2 and §8 keep stdio, SSE, per-user OAuth, runtime OpenAPI ingestion, and caller connection selection out of the round-3 types. |
| S2 — exact citation failures | CLOSED | Source baseline below, corrected `openapi-operation.ts` evidence in §1.4 and §2.1, corrected Vantage evidence in §9/G3, and merged PR #454 baseline in §3 and §9/G6. |
| N1 — line-range overshoots and evidence format | CLOSED | Narrow `file:line` citations throughout; merged files use the explicit `origin/effect/v4:` convention. |
| M8 — approval authority route and in-transaction predicates | CLOSED | §4.1–§4.5; `toolgw-slices.md` S2b; matrix row 20. |
| M9 — dispatch `gw_run` lifecycle and audit correlation | CLOSED | §4.7 and §7.1; `toolgw-slices.md` S2b; matrix rows 19, 22, and 27. |
| M10 — canonical request digest and post-claim caller abort | CLOSED | §2.1 and §4.8; `toolgw-slices.md` S2b; matrix rows 14 and 23. |
| M11 — static operation transport fields | CLOSED | §1.2–§1.5 and §2.1–§2.2; `toolgw-slices.md` S1a/S3; matrix rows 12–14 and 16. |
| M12 — TypeScript 7 has no JS compiler API for the guard | CLOSED | §6.1; `toolgw-slices.md` S1a. |
| M13 — static guard and digest-closure evasions | CLOSED | §6.2; `toolgw-slices.md` S1a. |
| M14 — S1b/S2a CI check breakage | CLOSED | `toolgw-slices.md` S1b step 10 and S2a step 9/Done proof. |
| S3 — approval DDL ownership and key contract | CLOSED | §7.1–§7.2; `toolgw-slices.md` S2b; matrix row 26. |
| S4 — citation drift and PR #454 merge state | CLOSED | Source baseline, §1.4, §3, §9/G3 and §9/G6; matrix rows 5 and 13. |
| N2 — tied-timestamp approval-queue pagination | CLOSED | §4.1; `toolgw-slices.md` S2b step 14; matrix row 25. |
| M15 — guard evasion: non-identifier computed access, `ObjectPattern` keys, `TSImportEqualsDeclaration`, module-level `new`, `Set.add` | CLOSED (round-3 review fixes applied by the thread owner) | §6.2; `toolgw-slices.md` S1a step 7. |
| S5 — tightened read stranded by `requiresApproval`-only deferred dispatch | CLOSED | `approval` refused at S1a registration; `mayRequireApproval` wired in `toolgw-slices.md` S2b step 5. |
| S6 — S1b `gatewayStore` signature vs CI `approved-write` | CLOSED | `toolgw-slices.md` S1b files and Done proof. |
| S7 — four hardcoded role/DSN sites in `share-check.ts` | CLOSED | `toolgw-slices.md` S1b step 10. |
| S8 — concurrent code-mode writes strand a second approval | CLOSED | `toolgw-slices.md` S4 step 2 (`writePending` latch). |
| N3 — lease bound, file lists, `detail()` select, span route classifier | CLOSED | §4.1, §4.7 item 12, §4.2; `toolgw-slices.md` S2b and S3 file lists. |

## Source baseline and citation convention

Executor is cited at commit `9313d520e46cfaae9ee5691bff0855801ace7359`. Stellarc's current upstream baseline is local `origin/effect/v4` at `4e52b889d17b1077f94292b1b79c1f176fdccc3b`; it includes merged PR #453 (`040bfa3e`, DELETE `/mcp` and truthful status) and merged PR #454 (`4e52b889`, bare-function diagnosis in codemode). The adjacent worktree is still `5d71178bc2108afe99add10c306856df527107b8`, so files that differ from the merged baseline are cited as `origin/effect/v4:<repo-relative path>:<line>` rather than as clickable stale worktree lines. The differing files are `apps/stellarc-gateway/src/main.ts`, `apps/stellarc-gateway/src/console.html`, `apps/stellarc-gateway/src/console.js`, `apps/stellarc-gateway/src/http-check.ts`, `apps/stellarc-gateway/src/issuer-token-check.ts`, `apps/stellarc-gateway/src/messages-check.ts`, `apps/stellarc-gateway/src/share-check.ts`, `apps/toolgw/src/codemode.ts`, `apps/toolgw/src/codemode-check.ts`, and `apps/toolgw/src/mcp.ts`. Unchanged Stellarc files are cited at their worktree paths.

## 1. Trusted integration contract

### 1.1 Integration definitions are checked-in TypeScript, not a plugin framework

An integration is a small, trusted, checked-in TypeScript module under `apps/toolgw/src/integrations/`. There is no runtime plugin loader, package installer, remote schema fetch, or extension marketplace. Smallest-change implementation: one `integration-registry.ts` outside the guarded directory plus one module per integration; the registry explicitly imports the checked-in modules so no runtime discovery or broad sibling imports are needed.

This matches the current server-owned configuration shape: [`integrations.ts:18-32`](../../../apps/toolgw/src/integrations.ts#L18) reads the Resend org, connection, and secret from server environment, and [`integrations.ts:34-45`](../../../apps/toolgw/src/integrations.ts#L34) derives the one exposed operation plan, grant binding, and credential resolver from that configuration. The round-3 contract formalizes that shape without introducing a new framework.

### 1.2 Contract surface: static transport descriptors, pure functions only

```ts
import type { EffectClass } from "./openapi-operation";
import type { z } from "zod";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type ParameterRule = { readonly required?: boolean; readonly maxChars: number };
type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

interface ApiTransport {
  readonly kind: "api";
  readonly endpoint:
    | { readonly mode: "fixed"; readonly origin: string } // compile-time literal, https or loopback fixture
    | { readonly mode: "nonproduction-fixture" }; // explicit test-only binding-selected endpoint
}

interface McpTransport {
  readonly kind: "mcp";
  readonly transport: "streamable-http"; // the only MCP transport in scope
}

interface IntegrationOperationBase {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly effectClass: EffectClass; // "none" | "reversible" | "compensatable" | "irreversible"
  readonly inputSchema: z.ZodType;   // normalized to JSON Schema for pinning
  readonly outputSchema: z.ZodType;
  readonly transformInput?: (input: unknown) => unknown;  // synchronous, pure
  readonly transformResponse?: (result: unknown) => unknown; // synchronous public projection/redaction
  readonly approval?: (input: unknown) => "ask" | undefined; // tighten-only; reads only; S1a registration refuses it until S2b wires `mayRequireApproval`
}

interface ApiOperation extends IntegrationOperationBase {
  readonly kind: "api";
  readonly method: Method;
  readonly pathTemplate: string;
  readonly path?: Readonly<Record<string, ParameterRule>>;
  readonly query?: Readonly<Record<string, ParameterRule>>;
  readonly body?: z.ZodType; // transport-body schema when the method has one
}

interface MirroredMcpOperation extends IntegrationOperationBase {
  readonly kind: "mcp";
  readonly upstreamTool: string;
  readonly upstreamToolDigest: string; // lowercase hex SHA-256 over the four-field canonical tuple
}

type IntegrationOperation = ApiOperation | MirroredMcpOperation;

interface Integration {
  readonly id: string;
  readonly revision: string;
  readonly transport: ApiTransport | McpTransport;
  readonly operations: readonly IntegrationOperation[];
}
```

Integration modules import these contract types with `import type { Integration } from "../integration-types"`; the type file itself type-imports `EffectClass` from `openapi-operation.ts`, so there is no runtime dependency in either direction.

There is no runtime `plan(input)` closure. For API operations, `method`, `pathTemplate`, `path`, `query`, and `body` are static data that are joined with the server-side binding endpoint/credential metadata and compile directly into the existing `OperationPlan` shape at [`openapi-operation.ts:11-22`](../../../apps/toolgw/src/openapi-operation.ts#L11). `transformInput` only projects already validated public input into the operation's declared `{path,query,body}` argument shape; it cannot choose a method, origin, path template, upstream tool, or credential. For mirrored MCP operations, `transformInput` only projects to upstream arguments. `transformResponse` only redacts/projects a result before output validation. The invocation pipeline is fixed and ordered: validate public input with `inputSchema`; run pure `transformInput`; validate the resulting transport arguments through the existing preparer/upstream argument boundary; execute through the server-owned transport; perform reflected-credential refusal before any response transform (the existing executor scan for API calls, and the same server-side scan over resolved credential/header values for mirrored MCP results); run pure `transformResponse`; then validate the public result with `outputSchema` before returning it. For an approval-gated mutation, a reflected-secret, transform, or output-validation failure after dispatch is outcome-unknown rather than a clean failure, because the upstream effect may already have committed.

Deliberately absent from round-3 types: stdio, SSE, per-user OAuth, runtime OpenAPI URL loading, per-user connection IDs supplied by callers, and model-controlled approval flags. Round-3 support is streamable-HTTP MCP plus the existing compile-time OpenAPI/HTTP executor path. For contrast, Executor's OpenAPI part allows either a URL or an already-present document but confines every request to declared `allowedOrigin` values ([`part.ts:40-57`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/apps-next/src/internal/openapi/part.ts#L40)); Stellarc round 3 keeps the document/operations checked in and does not take the runtime URL option.

`EffectClass` is reused verbatim from [`openapi-operation.ts:5-9`](../../../apps/toolgw/src/openapi-operation.ts#L5) rather than redefined. Its approval floor remains the compiler rule at [`openapi-operation.ts:280`](../../../apps/toolgw/src/openapi-operation.ts#L280): non-GET operations, and operations whose effect is not `"none"`, require approval. Because `method` and `effectClass` are static inputs to that compiler, an `effectClass: "none"` operation cannot become a POST at runtime. An `approval` predicate may only turn a `"none"` GET/read into `"ask"`; it may not return `"allow"` and may not weaken the compile-time floor.

### 1.3 Compile-time validation stays authoritative

Static operation data is what makes the existing executor checks enforceable before any input arrives. `compileOperation` validates endpoint shape and fixture/HTTPS rules at [`openapi-operation.ts:183-223`](../../../apps/toolgw/src/openapi-operation.ts#L183), validates method/body compatibility and path-template syntax at [`openapi-operation.ts:224-246`](../../../apps/toolgw/src/openapi-operation.ts#L224), normalizes the body schema at [`openapi-operation.ts:261`](../../../apps/toolgw/src/openapi-operation.ts#L261), and freezes the compiled operation at [`openapi-operation.ts:262-281`](../../../apps/toolgw/src/openapi-operation.ts#L262). At preparation time path values cannot contain traversal, separators, or control characters and are encoded before URL revalidation ([`openapi-operation.ts:336-375`](../../../apps/toolgw/src/openapi-operation.ts#L336)). These checks cannot run against a hidden closure, which is why round 3 removes `plan(input)` rather than trying to inspect it.

### 1.4 ConnectionBinding is separate from Integration

`Integration` contains no org ID, connection ID, credential, or credential-bearing endpoint instance. Those live in server configuration as a `ConnectionBinding`:

```ts
interface ConnectionBinding {
  readonly org: string;
  readonly connectionId: string;
  readonly integrationId: string;
  readonly endpoint:
    | { readonly kind: "api"; readonly origin: string; readonly credentialHeader: "authorization" | "x-api-key" }
    | { readonly kind: "mcp-streamable-http"; readonly url: string; readonly credentialHeader: string };
  readonly credentialHandle: string; // server config key, never secret material
  readonly fixtureLoopback?: true; // explicit loopback allowance, checks/non-production fixture only
}
```

This separation is already the practical shape of the Resend configuration: the definition has one operation plan while org, connection, and secret come from `GATEWAY_RESEND_*` server configuration ([`integrations.ts:18-32`](../../../apps/toolgw/src/integrations.ts#L18), [`integrations.ts:34-45`](../../../apps/toolgw/src/integrations.ts#L34)). For a fixed-endpoint API integration the binding origin is only a server-configured copy of the static definition origin and startup validation requires exact equality; the `nonproduction-fixture` mode is the sole exception and exists so approval tests can use an operator-selected sink without weakening production integrations. For an MCP integration the streamable-HTTP URL is server configuration because it is deployment-specific. The binding never enters the checked-in digest as secret material. Changing a binding's endpoint, credential header, or credential handle requires a new `connectionId`; this prevents a mutable environment value from silently retargeting an already granted operation.

The compile-time executor behavior being reused is narrow: endpoints and path templates are validated as described in §1.3, JSON bodies are schema-validated before dispatch in [`openapi-operation.ts:384-389`](../../../apps/toolgw/src/openapi-operation.ts#L384), redirects are refused by `redirect: "error"` in [`openapi-operation.ts:552-560`](../../../apps/toolgw/src/openapi-operation.ts#L552), `content-length` is used only as a response-size bound in [`openapi-operation.ts:561-568`](../../../apps/toolgw/src/openapi-operation.ts#L561), and the successful result is `{kind:"completed",status,data}` without retained response headers in [`openapi-operation.ts:607-608`](../../../apps/toolgw/src/openapi-operation.ts#L607).

### 1.5 Resend example

The Resend definition is one checked-in module with hand-pinned static operations. Round 3 keeps only the existing read operation in S1a:

- integration id `resend`;
- operation `listDomains` with `kind: "api"`;
- static `method: "GET"` and `pathTemplate: "/domains"` against the fixed Resend API origin;
- empty static `path`/`query` rule sets and no body schema;
- `effectClass: "none"`;
- no embedded connection;
- no runtime OpenAPI document fetch;
- `transformResponse` projects the provider `{data:[{id,name,...}]}` shape to `{domains:[{id,name}]}` and drops every other field before output-schema validation.

The existing Resend fixture demonstrates the same fixed destination and server-only credential custody: the plan is a frozen literal at [`integrations.ts:6-16`](../../../apps/toolgw/src/integrations.ts#L6), and the resolver returns the server secret only for the fixed handle at [`integrations.ts:39-45`](../../../apps/toolgw/src/integrations.ts#L39).

### 1.6 First mirrored MCP example — Vantage with an org-owned static bearer

The named first upstream is the owner's existing **Vantage** MCP integration class, re-provisioned with a fresh org-owned static bearer. That choice is grounded in the live inventory: Vantage is the only remote-MCP integration currently configured, uses header auth, and is failing because its credential is expired ([`stellarc-tools-replacement-r1.md:22-27`](../../../docs/spikes/stellarc-tools-replacement-r1.md#L22)). The exact upstream tool name and schema digest cannot be invented in this design; S3 must capture them offline from the approved upstream and check them in before activation. The shape is:

```ts
export const vantage: Integration = {
  id: "vantage",
  revision: "2026-12-08.1",
  transport: { kind: "mcp", transport: "streamable-http" },
  operations: [{
    kind: "mcp",
    name: "search",
    title: "Search Vantage",
    description: "Read-only search in the org-approved Vantage workspace.",
    effectClass: "none",
    inputSchema: /* checked-in public Zod schema */,
    outputSchema: /* checked-in public Zod schema */,
    upstreamTool: "<exact upstream tool name pinned in S3>",
    upstreamToolDigest: "<lowercase hex digest pinned in S3>",
  }],
};
```

`upstreamToolDigest` is the lowercase hex SHA-256 of `canonicalJson([name, inputSchema, outputSchema ?? null, annotations ?? null])` for the upstream tool, with no added prefix or encoding variation. This is the same four-field drift boundary Executor uses for remote MCP revisions at [`RemoteMcp.ts:832-840`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/apps-next/src/RemoteMcp.ts#L832). Pinning only an input schema would miss output-schema or annotation drift, including a read-only/destructive hint change.

Its binding is server configuration: `org`, `connectionId` such as `vantage-org-read`, `integrationId: "vantage"`, the operator-approved HTTPS streamable-HTTP URL, and `credentialHandle` naming the org-owned static bearer. Round 3 injects that bearer through the server-owned credential header named explicitly by the binding (`authorization` for a bearer); the remote client's reserved-header validation still applies, and there is no caller-selected credential header. The bearer value, URL selection, and upstream account are never caller inputs and never enter the integration module.

### 1.7 Approval write fixture, explicitly non-production

Round 3 includes exactly one checked-in write operation, `write_fixture.create`, solely to prove the approval path end to end before any real provider write is onboarded. It is a static API operation (`POST /sink`, public input `{note: string(1..64)}`, public output `{accepted: true}`, `effectClass: "irreversible"`, server-owned credential handle) mirroring the existing executable fixture at [`approved-write-check.ts:138-153`](../../../apps/toolgw/src/approved-write-check.ts#L138). Its transport uses `endpoint.mode: "nonproduction-fixture"`; it is registered only when a non-production fixture `ConnectionBinding` is explicitly configured. Loopback remains confined to checks through the existing explicit `fixtureLoopback` boundary, while the S5 non-production proof uses an operator-approved HTTPS sink. Real provider writes stay in Later until separately reviewed.

## 2. Revision pinning, grants, and visibility

### 2.1 definitionRevision

For each integration revision, using the same canonicalization implementation rather than a second ordering implementation (S1a may export the existing helper from `openapi-operation.ts` without changing behavior):

```text
definitionRevision =
  sha256(canonicalJson({ descriptor, schemas, codeDigest }))
```

- `descriptor` is pure JSON: integration id, revision, transport kind, fixed API origin where applicable, operation names, titles, descriptions, effect classes, and the static transport fields. For API operations those fields are method, path template, path/query rule descriptors, and normalized transport-body schema; for MCP operations they are upstream tool name and `upstreamToolDigest`.
- `schemas` are pure JSON Schema values for public input/output schemas. Zod schemas are normalized the same way Stellarc already normalizes the request-body schema with `z.toJSONSchema` in [`openapi-operation.ts:261`](../../../apps/toolgw/src/openapi-operation.ts#L261).
- `codeDigest` is a checked-in literal in `apps/toolgw/src/integration-digests.gen.ts`, keyed by integration id/revision. It is computed offline over the sorted list of `(repoRelativePath, sha256(sourceBytes))` for the integration module and every transitive value import beneath `apps/toolgw/src/integrations/helpers/`. The digest manifest is not part of the executable closure being hashed; putting the literal inside the file it hashes would be self-referential. Integration modules therefore do not import their own digest—the runtime registry combines the pure definition with the manifest entry.
- `../integration-types` is `import type` only, so it is erased from the runtime closure; value imports outside the integration tree are prohibited by §6. Every `./helpers/*` value import is part of the runtime closure and part of `codeDigest`.
- The registry check recomputes that literal and fails closed when it is stale or missing. This makes transformation and approval-predicate code part of the pinned artifact rather than only a schema-level hash.

This deliberately differs from Executor's remote-tool revision input, which hashes the upstream tool descriptor and schemas rather than local TypeScript source ([`RemoteMcp.ts:832-840`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/apps-next/src/RemoteMcp.ts#L832)). Executor does not need to pin checked-in Stellarc transform code; Stellarc does.

The concrete approval `requestDigest` is also canonical. S2b changes `openapi-operation.ts` from `digest(JSON.stringify([url.href, body ?? null]))` at [`openapi-operation.ts:392`](../../../apps/toolgw/src/openapi-operation.ts#L392) to:

```text
sha256(canonicalJson([method, origin, pathname, sortedQuery, body]))
```

where `sortedQuery` is the array of `[name,value]` entries after preparation, sorted by name and then value using the same deterministic string ordering as `canonicalJson` (preserving duplicate names), and `body` is the schema-parsed JSON value or `null`. This must not use key-insertion-dependent object ordering; `canonicalJson` already sorts object keys recursively at [`openapi-operation.ts:89-107`](../../../apps/toolgw/src/openapi-operation.ts#L89).

### 2.2 Mirrored MCP schema drift

For a mirrored remote MCP operation, the integration source statically pins `upstreamTool` and the four-field `upstreamToolDigest` defined in §1.6. Startup performs an upstream `tools/list` before activation; direct MCP `tools/list` and dispatch also compare the currently advertised upstream tool. Any mismatch in name, input schema, output schema (with absent represented as `null`), or annotations (with absent represented as `null`) marks the mirrored operation unavailable and refuses dispatch. The pinned `definitionRevision` never mutates at runtime.

Stellarc's existing remote client is already the right narrow substrate: it is streamable-HTTP only, pins MCP protocol `2025-11-25`, restricts endpoints to HTTPS or loopback, disables redirects, and treats endpoint URL and headers as server-owned ([`remote-mcp.ts:13-24`](../../../apps/toolgw/src/remote-mcp.ts#L13), [`remote-mcp.ts:127-168`](../../../apps/toolgw/src/remote-mcp.ts#L127), [`remote-mcp.ts:203-245`](../../../apps/toolgw/src/remote-mcp.ts#L203)). Round 3 mounts and constrains that substrate; it does not add transports.

### 2.3 Grants extend the existing operationScope mechanism

No new grant table is introduced. The existing mechanism is generalized from one operation scope to a set:

- `createAgent` currently accepts one optional `operationScope` and whitelists exactly its single `.scope` value in addition to `llm:stream` and `mcp:status` ([`store.ts:229-247`](../../../packages/core-auth/src/store.ts#L229)).
- Round 3 changes that input to a bounded org-keyed set of operation grants (for example `operationScopes: ReadonlyMap<string, ReadonlySet<string>>`, supplied by the host rather than importing the app registry into core) while keeping the same `gw_principal.permissions` storage and `store.authorize` enforcement path. `gw_principal.permissions` is durable `jsonb` on the principal row ([`store.ts:50`](../../../packages/core-auth/src/store.ts#L50)), and authorization still requires an exact `.includes(action)` match at [`store.ts:477-478`](../../../packages/core-auth/src/store.ts#L477). No `gw_tool_grant` table is added.
- Each grant remains deterministic and revision-bound: `mcp:<definitionRevision>:<sha256(canonicalJson([org, connectionId, integrationId, operation, bindingDigest]))>`, preserving the binding-digest pattern already used by [`integrations.ts:34-42`](../../../apps/toolgw/src/integrations.ts#L34). `bindingDigest` is `sha256(canonicalJson([org, connectionId, integrationId, endpoint, credentialHandle, fixtureLoopback ?? false]))`; optional/absent fields are normalized explicitly rather than emitted as `undefined`, and it contains no secret value.
- Repinning a definition changes `definitionRevision`; old permission strings no longer match any live operation. A human must explicitly re-grant through `/manage/agents` or an equivalent server-side permission update. That is intentional revocation-on-edit.

`/manage/agents` remains the human grant surface for static agents. Its current console offers only the `llm:stream` and `mcp:status` checkboxes (`origin/effect/v4:apps/stellarc-gateway/src/console.js:122-130`), while the server currently validates arbitrary action strings only through the `createAgent` whitelist ([`store.ts:229-247`](../../../packages/core-auth/src/store.ts#L229)). S1b extends the console/API vocabulary to exact operation grants; S2b adds the separate explicit `approvals:accept` action. Neither step silently broadens existing agents.

For `stellarc-auth` issuer-synced principals, exact operation grants may flow through after normalization, but approval authority may not. Round 3 strips both `manage` and `approvals:accept` in the issuer-token adapter where only `gateway:` permissions are retained and prefix-stripped today ([`issuer-tokens.ts:379-386`](../../../apps/stellarc-gateway/src/issuer-tokens.ts#L379)), and strips both again in the store derivation before issuer permissions are upserted ([`store.ts:296-324`](../../../packages/core-auth/src/store.ts#L296)). Therefore `approvals:accept` can exist only as a direct principal permission granted by a human to a local static agent; an issuer decision cannot mint or preserve it. Delegated principals do not receive tool-operation authority in round 3: the existing delegate token path is explicitly restricted to `llm:stream` and `mcp:status` ([`store.ts:380-391`](../../../packages/core-auth/src/store.ts#L380)), and `canReadIntegration` already rejects delegated callers (`origin/effect/v4:apps/stellarc-gateway/src/main.ts:853-857`).

### 2.4 Visibility

Visibility is server-side authorization, not caller-controlled filtering. Only integration operations with a configured `ConnectionBinding` in the caller's org are discoverable at all, and MCP initialize/list/call authorization then checks the exact operation grant; the sole host diagnostic exception is `tools.stellarc.status` as defined in §3. Browser management visibility remains redacted: approval projections expose IDs, integration, operation, effect class, expiry, state, and a redacted input summary, but never secrets, upstream response bodies, authorization headers, or full provider payloads. This mirrors the existing MCP integration visibility helper, which filters both listings and calls by the caller's readable integrations (`origin/effect/v4:apps/toolgw/src/mcp.ts:32-37`).

## 3. MCP tool surface

Round 3 targets the Executor v2 browser-approval surface rather than Stellarc's current direct-tool shape:

- `tools/list` exposes the browser-mode meta-tools `skills`, `search`, `describe`, `call`, `execute`, and `resume`; integration operations are discovered through `search`/`describe` rather than being listed as direct MCP tools. Executor's browser toolkit contains exactly those six entries ([`tools.ts:38-45`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/mcp/src/contracts/tools.ts#L38)) and v2 addresses callable tools as `tools.<slug>.<tool>` ([`SKILL.md:64`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/app-templates/executor/skills/code-mode/SKILL.md#L64)). Round 3 implements a scoped static `skills` surface: `{}` lists the single Stellarc entry skill and `{app:"stellarc",name:"stellarc"}` reads it; file/version/revision/account navigation is rejected rather than emulated.
- `tools.stellarc.status` is the single host built-in diagnostic operation preserved for existing operator/client checks. It is not an `Integration`, has no `ConnectionBinding`, credential, upstream transport, or revision-bound integration grant, and is not a direct top-level MCP tool; it is callable only through `call` or code mode and is authorized by the same `mcp:status` admission used for the MCP surface. This is the sole host-operation exception to the integration grant model. All upstream/API operations remain revision/binding-grant operations.
- `search` accepts the v2 paging/filter fields `{query?, namespace?, limit?, offset?}`; `describe` takes `{paths}`; `call` takes `{calls}` where each request is `{path,input}` (one request or a non-empty array); `execute` takes `{code}`. These are the exact v2 input shapes at [`execute.ts:290-356`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/mcp/src/contracts/execute.ts#L290) and [`execute.ts:193-195`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/mcp/src/contracts/execute.ts#L193). Executor runs `call` through the same execution machinery and returns a completed execution whose value is one `CallOutcome` for a singleton or an array for batch input ([`implementation/server.ts:319-333`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/mcp/src/implementation/server.ts#L319), [`implementation/execute.ts:2497-2504`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/mcp/src/implementation/execute.ts#L2497)); Stellarc follows that envelope rather than returning a tool-specific bare value.
- `execute` user code is a program body with top-level `await`/`return`, not an arrow-function expression to be invoked by the host. Executor's parser treats the input as a program body and explicitly permits top-level `return`/`await` ([`implementation/execute.ts:764-773`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/mcp/src/implementation/execute.ts#L764)). Stellarc's bare-function escape is already closed in the merged baseline: PR #454 detects a function result or bare function expression and fails with `program_is_a_function` at `origin/effect/v4:apps/toolgw/src/codemode.ts:218-263`.
- Read operations run directly through `call` or `tools.*` inside code mode. Writes pause with `approval-required` rather than executing. In-program discovery uses the same authorized registry as direct MCP calls; Executor's code-mode environment exposes tool namespaces plus `tools.search` and `tools.search.describe` ([`implementation/execute.ts:2087-2117`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/mcp/src/implementation/execute.ts#L2087)). Executor v2 resumes the same paused in-memory program fiber; Stellarc deliberately does **not** emulate that across a human approval. A write reached inside `execute` terminates that program with the pending approval result after internal tool-call accounting and scope rechecks, the remainder of the program is not run, and the later top-level MCP `resume` dispatches only the frozen write. The caller can start a new program after checking state. This is the durable-dispatch tradeoff chosen for crash safety and is explicit rather than hidden.
- Results include machine-readable `structuredContent` in addition to text `content`, matching the v2 result contracts in [`execute.ts:202-258`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/mcp/src/contracts/execute.ts#L202). Stellarc's current direct status/call responses are text-only (`origin/effect/v4:apps/toolgw/src/mcp.ts:59-61`, `origin/effect/v4:apps/toolgw/src/mcp.ts:216-239`).

## 4. Approval authority and run lifecycle

### 4.1 Browser decision and queue routes

Human approval uses a minimal management surface protected by the existing browser boundary:

- `GET /manage/approvals` and `GET /manage/approvals/:id` require the existing OIDC browser session and return only the redacted projection; the projection's `detail()` select includes `dispatch_run_id`.
- `POST /manage/approvals/:id/decide` accepts exactly `{ action: "accept" | "decline" | "cancel" }` for browser-authenticated local humans. It remains beneath `/manage/`, uses cookie OIDC session authentication, and is subject to the same exact-Origin POST boundary used by management routes (`origin/effect/v4:apps/stellarc-gateway/src/main.ts:750-767`); the browser helper itself rejects a mismatched Origin before reading the session at `origin/effect/v4:apps/stellarc-gateway/src/main.ts:412-418`.
- No bearer token is accepted on any `/manage/approvals*` route, and a failed browser session never falls through to machine authentication.
- A pending write's MCP result includes `approvalUrl` pointing at the console approval detail route.
- A small console section lists pending and recently decided approvals for the org and renders only the redacted projection.

`approvals.queue()` uses `(created_at, id)` keyset pagination before the console inbox ships: `ORDER BY created_at DESC, id DESC`, with an opaque cursor encoding the last row's pair and a descending keyset predicate `(created_at, id) < (cursor_created_at, cursor_id)`. The current created-at-only cursor at [`tool-approval.ts:627-650`](../../../apps/toolgw/src/tool-approval.ts#L627) can skip tied timestamps, a limitation explicitly documented by the check at [`tool-approval-check.ts:1315-1318`](../../../apps/toolgw/src/tool-approval-check.ts#L1315).

The durable queue core already records actor, org, subject, delegation, operation, digests, redacted projection, encrypted envelope, expiry, and decision state in `gw_tool_approval` ([`tool-approval.ts:43-67`](../../../apps/toolgw/src/tool-approval.ts#L43), [`tool-approval.ts:319-353`](../../../apps/toolgw/src/tool-approval.ts#L319)); the missing piece is the wired decision surface, not a new approval framework.

### 4.2 Dedicated machine decision route

Machine cancellation and the narrow Terminus-as-approver accept move off `/manage/` entirely:

```text
POST /v1/approvals/:id/decide
{ "action": "cancel" | "accept" }
```

`main.ts`'s span route classifier (`origin/effect/v4:apps/stellarc-gateway/src/main.ts:652-662`) learns this path so the decision span carries a route name.

The route is bearer-only and outside the browser surface:

1. reject any `Cookie` header, including a request that has both Cookie and Bearer;
2. require exactly one syntactically valid Bearer credential;
3. reject any `x-stellarc-delegation` header;
4. reject machine `decline` and every other action;
5. admit issuer-token-shaped bearer values only through `issuer.admit`, using the same live-admission pattern as `/mcp` at `origin/effect/v4:apps/stellarc-gateway/src/main.ts:791-829`; never trust issuer claims embedded client-side;
6. authenticate without opening a run (`admit=false`): cancel uses ordinary MCP caller authentication (`mcp:status`), while accept uses the exact `approvals:accept` permission as an admission precheck;
7. call `tool-approval.ts` `decide()` with an explicit `channel: "machine"` and the authenticated principal org/id/subject. The route never makes the final authority decision itself.

Because the route accepts no cookies, it is not a CSRF boundary and does not need the browser exact-Origin check. Because it is outside `/manage/`, the unconditional browser boundary at `origin/effect/v4:apps/stellarc-gateway/src/main.ts:750-754` cannot confuse it with a browser decision; the route is added explicitly to the machine-path gate at `origin/effect/v4:apps/stellarc-gateway/src/main.ts:771-790` rather than overloading `/manage/`. Static principals and issuer-admitted principals both still have to pass the row-lock predicates in §4.3; an issuer-token principal can therefore only withdraw its own pending approval and can never satisfy the local-agent accept predicate.

### 4.3 Authority predicates are enforced inside `decide()` under the row lock

By default only an enabled same-org local human may accept or decline. The existing core enforcer currently requires `kind='human'` for every decision action and selects only that kind at [`tool-approval.ts:372-374`](../../../apps/toolgw/src/tool-approval.ts#L372); round 3 makes a targeted authority change rather than rewriting the queue. `decide()` gains an explicit channel (`"browser"` or `"machine"`) and, inside the same transaction that locks `gw_tool_approval` with `FOR UPDATE` at [`tool-approval.ts:367-374`](../../../apps/toolgw/src/tool-approval.ts#L367), selects the decider's `kind`, `origin`, and `permissions` from `gw_principal` and enforces every predicate there:

- browser `accept`/`decline`: channel is browser, decider is enabled in the row org, `kind='human'`, and `origin='local'`;
- browser operator `cancel`: same browser-local-human predicate, with the existing cancelable-state rule (pending, or approved but not yet claimed) preserved;
- machine caller `cancel`: channel is machine, action is cancel, row state is exactly `pending`, `row.actor` is the authenticated principal id, `row.subject` is the authenticated subject, no delegation was used, and `row.delegation IS NULL`;
- machine agent `accept`: channel is machine, action is accept, decider is `kind='agent'` and `origin='local'`, the permissions snapshot contains the exact string `approvals:accept`, row state is exactly `pending`, `row.actor` is the decider, `row.subject` is the decider, and `row.delegation IS NULL`;
- machine `decline`, delegated decisions, cross-actor cancellation/acceptance, issuer-minted agent authority, and every browser/machine channel mismatch: forbidden;
- expiry and claim state remain DB-clock predicates in the same transaction, as already implemented at [`tool-approval.ts:375-412`](../../../apps/toolgw/src/tool-approval.ts#L375).

The local/OIDC constraint matters because issuer-synced principals are stored as `kind='human'` with `origin='stellarc-auth'` ([`store.ts:303-324`](../../../packages/core-auth/src/store.ts#L303)) while the schema distinguishes that origin from local principals ([`store.ts:50-53`](../../../packages/core-auth/src/store.ts#L50)). `kind='human'` alone is therefore never browser approval authority.

Decision audits stop using the misleading `human` key. Both the attempt and terminal decision audit record `{ decider, deciderKind: "human" | "agent" }` with the decider kind read in the transaction; `decided_by` remains the durable principal id. `tool-approval-check.ts` is updated from its current `payload.human` assertions at [`tool-approval-check.ts:395-397`](../../../apps/toolgw/src/tool-approval-check.ts#L395) and [`tool-approval-check.ts:1256-1260`](../../../apps/toolgw/src/tool-approval-check.ts#L1256).

No caller-supplied boolean, argument, MCP resume payload, or issuer permission can approve anything. `resume` contains `{ requestId }` only and consumes a decision already stored server-side.

### 4.4 Caller cancellation and resume identity

A caller may cancel its own approval while pending. Cancellation is a withdrawal, not approval. Machine cancellation uses only `POST /v1/approvals/:id/decide`; browser operator withdrawal uses only the `/manage/` route. There is no shared ambiguous branch.

Cross-session resume by the same caller is allowed. Justification: Stellarc resumes a durable frozen dispatch by re-authenticating `(org, actor, subject, delegation=null)`; it is not resuming a live in-memory program fiber, so a client reconnect during a fifteen-minute human decision does not weaken authority. This differs intentionally from Executor browser mode, whose resume identity includes the session because it resumes an in-memory continuation ([`implementation/server.ts:193-197`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/mcp/src/implementation/server.ts#L193), [`implementation/server.ts:134-138`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/mcp/src/implementation/server.ts#L134)).

### 4.5 Explicit model-assisted accept opt-in

For the owner's existing Terminus-as-approver workflow, model-assisted accept is a narrow server-side capability, not a prompt convention:

1. a human grants the exact permission string `approvals:accept` to that local static agent through `/manage/agents` or an equivalent server-side permission update;
2. the principal must be `kind='agent'` and `origin='local'`; an issuer-synced `kind='human'` principal cannot use this opt-in;
3. the agent must be the approval's own actor and subject (`row.actor=decider.id` and `row.subject=decider.id`), with `delegation=null`;
4. the approval must still be pending and unexpired;
5. the decision audit records the agent as `{decider, deciderKind:"agent"}`, not as a human.

This is a targeted change to the decision authority check and audit payload in `tool-approval.ts`; it is not a general self-approval mode and does not permit delegation. Existing approvals already persist the actor, subject, and delegation fields needed for that comparison ([`tool-approval.ts:255-265`](../../../apps/toolgw/src/tool-approval.ts#L255), [`tool-approval.ts:319-353`](../../../apps/toolgw/src/tool-approval.ts#L319)). Without the server-side permission the same request is forbidden, so no client-controlled flag can mint approval authority.

### 4.6 MCP resume outcomes

`resume` input is exactly `{ requestId: string }`, matching Executor's browser-mode contract ([`browser-tools.ts:23`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/mcp/src/contracts/browser-tools.ts#L23)). It never carries an answer. Results are:

- still pending: the same pending approval projection, including `approvalUrl` and expiry;
- accepted and claimed: dispatch result;
- declined: `denied`;
- caller-cancelled/operator-cancelled: `cancelled`;
- expired: `unavailable` with reason `expired`;
- unknown, malformed, wrong caller, or wrong org: `unavailable` with a non-enumerating reason;
- claimed by another live dispatch: `busy`;
- dispatch lease lost after a crash: explicit `outcome-unknown` plus the safe-read warning.

Executor models the same user-facing classes: browser answers are accept/decline/cancel ([`browser-tools.ts:16-20`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/mcp/src/contracts/browser-tools.ts#L16)), resume failures include expired/not-found/answered/lost ([`execute.ts:140-167`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/mcp/src/contracts/execute.ts#L140)), and a second in-flight resume is rejected as busy ([`executions.ts:900-904`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/mcp/src/implementation/executions.ts#L900)). Stellarc's intentional safety improvement is to make `outcome-unknown` explicit rather than collapsing it into a denial. That follows Executor's own warning that an already answered approved call may still be running and its outcome is not replayed ([`execute.ts:114-123`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/mcp/src/contracts/execute.ts#L114)).

### 4.7 Enqueue run and dispatch run are separate and durable

Round 3 separates authorization provenance from execution occupancy:

1. The admission run opened for `approvedWrite.request` is the enqueue run. It proves that the caller had authority when the frozen approval was created.
2. When `approvals.enqueue()` commits, that enqueue run is immediately finished `completed`; its ID remains in `gw_tool_approval.run_id` as provenance. A pending approval therefore holds no active run slot and cannot trip `terminal_backlog`, whose admission guard is at [`store.ts:604-608`](../../../packages/core-auth/src/store.ts#L604).
3. The enqueue run is never registered for post-response abort cleanup once enqueue commits.
4. If the process crashes between enqueue commit and finishing the enqueue run, the maintenance loop reconciles it before ordinary terminal recovery: a still-running enqueue run whose approval row is committed is completed because no external effect was attempted. The lookup uses the new index on `gw_tool_approval(run_id)`.
5. `resume` first verifies that the approval is accepted, unexpired, and owned by the same caller. Inside the claim transaction the existing `recheck` still validates the frozen payload and current authority **before** the winning update, but it never creates a run. Because the enqueue run is already complete, this is no longer `recheckRun` against that old run. The implementation reuses/extracts the existing in-transaction authority evaluator at [`store.ts:439-512`](../../../packages/core-auth/src/store.ts#L439) rather than duplicating its credential/delegation rules; today that evaluator is shared by `recheckRun` at [`store.ts:521-572`](../../../packages/core-auth/src/store.ts#L521). The narrow round-3 helper evaluates the exact org/actor/subject/action/no-delegation context under the same advisory lock without requiring the completed enqueue run to be running and without opening an admission.
6. Only after the conditional claim update returns exactly one winner does the same transaction create the fresh dispatch `gw_run` through a transaction-scoped store helper and persist its id in `gw_tool_approval.dispatch_run_id`. The narrow `onWin(tx,row)` boundary supplies the exact server-derived operation grant/action and the fresh resume request/trace; neither is client input. The helper mirrors the existing admission invariants—terminal-backlog/capacity guard at [`store.ts:604-610`](../../../packages/core-auth/src/store.ts#L604), `call.admit` audit plus run insert at [`store.ts:654-665`](../../../packages/core-auth/src/store.ts#L654)—but performs no nested transaction or second delegation spend. Since refused, expired, and losing claims return before that point, the F1 committed-refusal paths at [`tool-approval.ts:491-517`](../../../apps/toolgw/src/tool-approval.ts#L491) cannot commit an orphan dispatch run. If the dispatch admission helper itself refuses capacity/backlog or insertion fails, the whole claim transaction rolls back: the row remains approved and unclaimed, no frozen payload is released for dispatch, and the caller receives the ordinary capacity/backlog failure. A later resume is safe because no external effect was attempted.
7. The successful claim result carries `dispatchRunId` alongside the frozen payload. `run_id` remains enqueue provenance and is never repurposed.
8. Claim, report, and recover audits carry `dispatch_run_id` in addition to the existing approval/worker fields. Today those audits carry only the enqueue `row.run_id` at [`tool-approval.ts:518-527`](../../../apps/toolgw/src/tool-approval.ts#L518), [`tool-approval.ts:568-579`](../../../apps/toolgw/src/tool-approval.ts#L568), and [`tool-approval.ts:611-623`](../../../apps/toolgw/src/tool-approval.ts#L611).
9. The dispatch run is settled by `report`: success/failure on deterministic outcomes, `outcome_unknown` when the mutation may have been dispatched but the outcome is uncertain. The same report transaction also closes the dispatch run (`completed` for succeeded, `failed` for failed, `interrupted` for outcome-unknown) through the transaction-scoped core-store helper `closeRun`. If closing fails, the terminal choice still commits with the report. So a crash after the report cannot turn a deterministic report into a lease-expiry false interruption, and a run that closes normally never makes `terminal_backlog` refuse another call. `outcome_unknown` is reported explicitly to the model/operator and is never rendered as a simple denial.
10. `approved-write.ts` settles the dispatch run in a `finally`, even when `approvals.report()` throws `409 not_reportable` because recovery already classified the row. The terminal run outcome is `completed`/`failed` only when the corresponding deterministic report commits; `outcome_unknown` or any report failure settles the run as `interrupted`, because the external effect is uncertain. The current sequencing at [`approved-write.ts:242-250`](../../../apps/toolgw/src/approved-write.ts#L242) skips `store.finish` in exactly that case and is explicitly superseded.
11. When `approvals.recover()` classifies a stale dispatch as `outcome_unknown`, the same recovery transaction also closes the row's `dispatch_run_id` as `interrupted` through `closeRun`, or commits only that terminal choice when closing fails; after that transaction commits, recovery finishes the run as `interrupted` (treating an already-settled identical terminal state as success). If closing failed and the process dies between those steps, the persisted terminal choice makes the existing `store.recover()` finish it immediately rather than waiting for the two-minute lease at [`store.ts:720-728`](../../../packages/core-auth/src/store.ts#L720).
12. Lease expiry is longer than the executor timeout. Executor's default consume-once approval lifetime is fifteen minutes ([`tools.ts:73-79`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/sdk/src/contracts/tools.ts#L73)); Stellarc uses the same approval TTL for parity and a dispatch lease strictly greater than the operation timeout. In every case `claimLeaseSeconds` stays strictly below the `gw_run.recover_after` two-minute default ([`store.ts:56`](../../../packages/core-auth/src/store.ts#L56)), or the dispatch run is created with an explicit later `recover_after`, so `store.recover()` never reclaims a live dispatch as stale.
13. The reclaim path treats a dead dispatch as `outcome_unknown`, never as safe to retry automatically. This matches Stellarc's executor semantics: after a mutation dispatch, errors carry `outcomeUnknown: true` in [`openapi-operation.ts:612-625`](../../../apps/toolgw/src/openapi-operation.ts#L612).

The existing single-winner database claim shape stays: one atomic `UPDATE` requires state `approved` and expiry in the future at [`tool-approval.ts:506-517`](../../../apps/toolgw/src/tool-approval.ts#L506); once a winner transitions the row to `dispatching`, a concurrent claimant can no longer satisfy the state predicate. What changes is that the winning row also receives a persisted dispatch run before dispatch, and losing/refused paths never create one.

### 4.8 Caller signal ends at claim commit

Caller disconnect is a pre-claim cancellation signal only. In `approved-write.ts` the caller signal may be observed by the deferred `source.input` callback while it is re-authenticating and claiming. It is **not** passed as the third `callerSignal` argument to `executeWithDeferredArgs`, because that argument is wired into the same abort controller used by the upstream `fetch` for the whole call at [`openapi-operation.ts:452-462`](../../../apps/toolgw/src/openapi-operation.ts#L452) and [`openapi-operation.ts:552-560`](../../../apps/toolgw/src/openapi-operation.ts#L552). After the deferred callback returns the frozen args, dispatch is bounded only by the operation timeout and internal controller. A client disconnect cannot turn into an aborted live write; timeout/crash becomes explicit `outcome_unknown` instead.

## 5. Executor v2 parity target and migration

The target is Executor v2 `/mcp` in browser-approval mode. Executor v2 still contains a v1 legacy URL shim, but its header says those URLs exist only for the v1 shutdown/migration path and are rewritten into v2 MCP resources ([`v1-legacy-mcp.ts:1-13`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/apps/hosted/cloud/src/implementation/v1-legacy-mcp.ts#L1)). The owner's live deployment is nevertheless v1 `2dc399e5`, consumed by Hermes with API-key auth ([`stellarc-tools-replacement-r1.md:11-13,56-59`](../../../docs/spikes/stellarc-tools-replacement-r1.md#L11)); its deployed default was model-managed elicitation and its pause/resume convention is recorded at [`stellarc-tools-replacement-r1.md:48-52,68-72`](../../../docs/spikes/stellarc-tools-replacement-r1.md#L48). Therefore this design does not emulate v1 addresses, v1 connection/account input conventions, or v1 self-resume behavior; the client migration is explicit.

Stellarc accepts only the default browser behavior and explicit `elicitation_mode=browser` (including the literal compatibility value `default`, treated as the server default); `model`, `native`, `automatic`, duplicates, and unknown values receive HTTP 400. Executor parses at most one `elicitation_mode` and otherwise rejects the address ([`grant.ts:104-115`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/packages/mcp-auth/src/contracts/grant.ts#L104)); the local reference returns HTTP 400 for an unsupported mode at [`mcp-oauth.ts:271-274`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/apps/local/server/src/implementation/mcp-oauth.ts#L271). Stellarc is intentionally narrower because only browser approval authority is implemented.

When `stellarc-auth` is configured, Stellarc serves `/.well-known/oauth-protected-resource/mcp` with the protected-resource metadata for the exact `/mcp` resource, and a 401 carries `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"`. When it is not configured, there is no fake OAuth metadata endpoint; a 401 carries only a plain `WWW-Authenticate: Bearer realm="stellarc-gateway"` challenge. Executor's local-server reference emits `resource_metadata` in the bearer challenge at [`mcp-oauth.ts:288-299`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/apps/local/server/src/implementation/mcp-oauth.ts#L288) and serves the well-known endpoint at [`server.ts:686-687`](https://github.com/UsefulSoftwareCo/executor/blob/9313d520e46cfaae9ee5691bff0855801ace7359/apps/local/server/src/implementation/server.ts#L686).

The owner's Hermes executor MCP entry must be re-pointed from Executor v1 to Stellarc's `/mcp?elicitation_mode=browser` endpoint. Concretely:

1. the bearer credential becomes a Stellarc static-agent or issuer-authorized credential, not an Executor API key;
2. tool addresses become v2-style `tools.<slug>.<tool>` discovered through `search`/`describe`, not v1 addresses;
3. connection/account selection is not client input; it is resolved from the server-side `ConnectionBinding`;
4. write approval is browser-first through `approvalUrl`, with optional server-side `approvals:accept` only for the explicitly provisioned Terminus agent;
5. old v1 inputs are rejected rather than translated, because silent translation would hide the authority and addressing change.

## 6. Static integration guard

### 6.1 Parser: `oxc-parser`, fail closed when unavailable

S1a adds `integration-registry-check.ts`, a blocking AST/import guard using `oxc-parser`. The repository cannot use the TypeScript JavaScript compiler API: root `package.json` pins `typescript@7.0.2` at [`package.json:80-95`](../../../package.json#L80), the lock entry is the native compiler package with platform binaries and only a `tsc` bin at [`bun.lock:2257`](../../../bun.lock#L2257), and the tree's own gate documents TypeScript 7 as the native compiler at [`tests/bun/ui-typecheck-budget-gate.test.ts:7-15`](../../../tests/bun/ui-typecheck-budget-gate.test.ts#L7). `oxc-parser@0.160.0` is already locked at [`bun.lock:1985`](../../../bun.lock#L1985); S1a promotes exactly that version to a direct root devDependency and updates the workspace lock metadata without introducing a new package version.

The check fails closed if the parser package, its native binding, or a parser API it requires cannot be loaded or if any guarded file cannot be parsed: it exits nonzero before accepting the registry. There is no regex fallback, no skip-on-missing-parser mode, and no optional warning-only path. A syntax error in an integration is a failed guard, not an unchecked module.

### 6.2 Import, free-identifier, mutation, and thenable rules

The guard walks `apps/toolgw/src/integrations/**` and fails closed on any violation:

- `../integration-types` may appear only as `import type`; it is never a runtime dependency of an integration module;
- value imports are limited to `zod` and path-normalized relative specifiers that resolve inside `apps/toolgw/src/integrations/helpers/` (`./helpers/...` from an integration module, or confined relative specifiers within that helper tree); no traversal escape, symlink escape (checked-in symlinks in the guarded closure are rejected), absolute paths, bare host modules, or sibling integration imports;
- every transitive helper value import is recursively parsed, guarded, and included in `codeDigest`;
- dynamic `import(...)` (`ImportExpression`) is banned, as is every `export ... from "..."` / `export * from "..."` with a module specifier;
- free value identifiers are controlled by an allowlist, not a blocklist (type-only positions are erased and are not runtime dependencies): only local bindings, allowed imported bindings, and the initial fixed pure built-ins `Array`, `BigInt`, `Boolean`, `JSON`, `Map`, `Math`, `Number`, `Set`, `String`, `undefined`, `NaN`, `Infinity`, `isFinite`, `isNaN`, `parseFloat`, and `parseInt` are permitted. Host/power values such as `process`, `Bun`, `fetch`, network constructors, `eval`, `Function`, `globalThis`, `global`, `self`, `Reflect`, `Proxy`, `WebAssembly`, `Worker`, `Buffer`, `Deno`, `module`, `exports`, `require`, timers, and `import.meta` are absent by construction rather than by name-only filtering; expanding the positive built-in list is itself a guarded design change;
- `.constructor`, `.prototype`, and `.__proto__` member access are banned, and every computed `MemberExpression` is banned whatever its object is (an identifier, a call result or a parenthesized expression), so `(() => {})["constructor"]` cannot reach the Function constructor; object/class computed keys named `constructor`, `__proto__`, or `prototype` are banned, and in `ObjectPattern` destructuring those keys and all computed keys are banned; `import x = require(...)` (`TSImportEqualsDeclaration`) is banned and the guard fails closed on any import or export node that is not on the allowlist; module-level `new` expressions count as non-declarative top-level calls and are banned;
- async functions/arrows, `await`, Promise construction/type use in transforms or approval predicates, generators, mutable module-level state (`let`, `var`, mutable class/module singletons), and non-declarative top-level calls are banned; whitelisted `zod` schema constructors are declarative. Inside transform/predicate/helper function bodies, member assignment/update is banned, assignment/update is allowed only for simple bindings declared in that function, and mutating member calls (`push`, `pop`, `shift`, `unshift`, `splice`, `sort`, `reverse`, `fill`, `copyWithin`, `set`, `delete`, `clear`, `add`) are banned so a module-level `const cache = {}` or `const seen = new Set()` cannot be used as hidden state;
- every exported integration has a current `codeDigest` covering the module and transitive helper closure;
- every operation has a unique name, pure JSON-schema-normalizable input/output schema, legal effect class, static transport fields valid for its kind, and static MCP digest shape where applicable.

The registry recursively freezes each integration definition at registration before any operation can dispatch. That freeze closes mutation of shared definition objects themselves; the static guard rejects hidden module-level object mutation because a closure-captured `const cache = {}` is not necessarily reachable from registration.

Runtime defense remains server-side. Transform/predicate results are invoked only synchronously and are rejected if thenable (`typeof result?.then === "function"`), even if the object hides a then method behind indirection; an async or thenable result is a definition integrity failure, never a promise to await. Credentials are never exposed to integration modules, upstream network access happens in the executor/remote-client layer, and dispatch is still bound to digest-scoped authorization. Transform output is bounded with the same `jsonBytes` discipline used for request data ([`openapi-operation.ts:109-145`](../../../apps/toolgw/src/openapi-operation.ts#L109)), and upstream response data is checked for reflected credential material before any response transform runs ([`openapi-operation.ts:596-606`](../../../apps/toolgw/src/openapi-operation.ts#L596)). Stellarc already uses a zero-finding blocking audit pattern for scope drift in [`tools/scope-audit/run.ts:1-9`](../../../tools/scope-audit/run.ts#L1); this registry check follows that model and is registered in `tools/spikes/auth-llmgw/split-checks.json` in S1a.

## 7. Approval persistence and key contract

### 7.1 DDL ownership in `packages/core-auth`

`gw_tool_approval` DDL is owned by `packages/core-auth`, not by `apps/toolgw`. S2b adds `packages/core-auth/src/tool-approval-schema.ts` (or equivalently inline DDL in `migrate.ts`, matching the existing `gw_model_share` pattern at [`migrate.ts:82-96`](../../../packages/core-auth/src/migrate.ts#L82)) and `migrate.ts` applies it and grants `SELECT,INSERT,UPDATE` to the exact runtime role. This avoids a `packages/core-auth -> apps/toolgw -> packages/core-auth` cycle: `tool-approval.ts` already value-imports `Denied` from the store at [`tool-approval.ts:7-10`](../../../apps/toolgw/src/tool-approval.ts#L7), so the core migration must not value-import the app module that currently exports `toolApprovalSchema` at [`tool-approval.ts:43-67`](../../../apps/toolgw/src/tool-approval.ts#L43).

The round-3 DDL includes the existing approval columns plus:

```sql
dispatch_run_id text
```

and, for existing installations, the equivalent `ALTER TABLE gw_tool_approval ADD COLUMN IF NOT EXISTS`. It also creates exactly:

```sql
CREATE INDEX IF NOT EXISTS gw_tool_approval_run_id
  ON gw_tool_approval(run_id);
```

`run_id` remains the enqueue provenance key used by crash reconciliation; `dispatch_run_id` is nullable because pending/approved/declined rows have no dispatch run.

### 7.2 `GATEWAY_APPROVAL_KEY`

Production approval payload encryption uses the exact environment variable `GATEWAY_APPROVAL_KEY`. Its value must be canonical standard base64 (including required padding) that decodes to exactly 32 bytes; startup rejects whitespace, base64url substitutions, incorrect length, and non-canonical encoding. This matches the core primitive's existing requirement that key bytes be exactly 32 bytes at [`tool-approval.ts:150-153`](../../../apps/toolgw/src/tool-approval.ts#L150). When approval-gated operations are configured/enabled, gateway startup fails closed if `GATEWAY_APPROVAL_KEY` is missing or malformed. Checks may derive fixture bytes from a fixture handle as they do at [`tool-approval-check.ts:16-18`](../../../apps/toolgw/src/tool-approval-check.ts#L16), but production wiring must never use that fixture literal or print the key.

## 8. Not built now / Later

Not in S1–S5:

- stdio MCP upstreams;
- SSE transport;
- per-user OAuth upstream connections;
- runtime OpenAPI URL loading or remote OpenAPI ingestion;
- delegated tool-operation authority;
- generalized GraphQL upstreams;
- a plugin marketplace or dynamic package loader;
- automatic redrive of `outcome_unknown` mutations.

These are not represented in round-3 types, because adding speculative fields now would become compatibility surface before the trust model exists.

## 9. Gaps to close before activation

| gap | required activation before production dependence |
|---|---|
| G1 | The owner's Hermes/T3 executor MCP entry is still external client configuration. S5 must produce the exact new `/mcp?elicitation_mode=browser` URL, credential format, and a capture of the old v1 entry being retired. |
| G2 | The approval console and browser/machine decision routes do not exist yet. S2b must activate them in the deployed gateway before any write proof can be meaningful. |
| G3 | The first mirrored MCP upstream needs a real org-owned static bearer and approved endpoint URL. The inventory shows a Vantage MCP/header-auth connection exists but its health credential is expired ([`stellarc-tools-replacement-r1.md:22-27`](../../../docs/spikes/stellarc-tools-replacement-r1.md#L22)); refreshing or replacing that credential is operator activation work, not code. |
| G4 | The checked-in non-production `write_fixture.create` operation still needs an operator-approved HTTPS mutation sink/test binding for write proof. A successful read-only proof does not activate approval-gated operations, and the fixture does not onboard any real provider write. |
| G5 | Approval-payload key management does not exist in the deployed gateway yet. S2b must provision canonical 32-byte `GATEWAY_APPROVAL_KEY` configuration and prove fail-closed startup without printing secrets; fixture bytes such as [`tool-approval-check.ts:16-18`](../../../apps/toolgw/src/tool-approval-check.ts#L16) are not production key management. |
| G6 | PR #454 is merged in `origin/effect/v4` (`4e52b889`) and the merged codemode refuses bare-function programs at `origin/effect/v4:apps/toolgw/src/codemode.ts:218-263`. Activation therefore does not wait for another code PR, but S5 must verify the deployed gateway is running a build that includes this baseline. |
