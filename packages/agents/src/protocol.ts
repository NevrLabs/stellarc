import { Effect, Schema } from "effect";

/** Wire contract between the control plane and a runtime node (arclet).
 * The plane is inert (D4): it hands out task descriptors; the node owns the
 * harness binary, its credentials, and the raw wire journal (D14/D21). */

const Id = Schema.NonEmptyString.pipe(Schema.check(Schema.isMaxLength(128)));
const Name = Schema.NonEmptyString.pipe(
	Schema.check(
		Schema.isMaxLength(64),
		Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
	),
);

/** Platform faults are retried on the runtime; agent faults never are. */
export const FAILURE_CODES = [
	"platform.harness_unavailable",
	"platform.harness_exited",
	"platform.protocol_error",
	"platform.lease_expired",
	"platform.node_error",
	"agent_error.refusal",
	"agent_error.max_tokens",
	"agent_error.max_turn_requests",
	"agent_error.prompt_failed",
	"agent_error.permission_denied",
	/** Terminal provider policy block (NEVR-951, Multica #11982's shape):
	 * an explicit `reason`/`code`/`finish_reason`-style marker equal to
	 * `content_filter` on an exception from the prompt path. Never retried;
	 * the failure message names what was blocked, never a network
	 * suggestion. */
	"agent_error.provider_content_filter",
] as const;
export const FailureCode = Schema.Literals([...FAILURE_CODES]);
export type FailureCode = typeof FailureCode.Type;
export const isRetryable = (code: FailureCode) => code.startsWith("platform.");

export const ITEM_KINDS = [
	"message",
	"thinking",
	"tool_call",
	"tool_result",
	"file_change",
	"approval",
	"checkpoint",
	"config",
	"harness_meta",
	"usage",
	"push",
	/** Attempt-continuity seam (NEVR-415): the node emits it as the FIRST
	 * item of an attempt that resumed a prior one's transcript. */
	"resumed_from",
] as const;
export const ItemKind = Schema.Literals([...ITEM_KINDS]);
export type ItemKind = typeof ItemKind.Type;

export const McpServer = Schema.Struct({
	name: Name,
	command: Schema.NonEmptyString,
	args: Schema.Array(Schema.String).pipe(
		Schema.withDecodingDefaultType(Effect.sync(() => [] as Array<string>)),
	),
	env: Schema.Array(
		Schema.Struct({ name: Schema.String, value: Schema.String }),
	).pipe(
		Schema.withDecodingDefaultType(
			Effect.sync(() => [] as Array<{ name: string; value: string }>),
		),
	),
});
export type McpServer = typeof McpServer.Type;

/** Agent-level permission policy (NEVR-198). `autoAllow` holds glob-style
 * tool patterns (`read`, `grep`, `mcp:github.list_*`) that the node may
 * auto-approve without a human. A null policy preserves the legacy behaviour
 * exactly: every `session/request_permission` answered allow_once. */
export const PermissionPolicy = Schema.Struct({
	autoAllow: Schema.Array(
		Schema.NonEmptyString.pipe(Schema.check(Schema.isMaxLength(256))),
	).pipe(Schema.check(Schema.isMaxLength(256))),
});
export type PermissionPolicy = typeof PermissionPolicy.Type;

/** One permission request as the node reports it to the plane: the options the
 * harness offered plus the RESOLVED argument values (not the template), so the
 * deciding human sees what would actually run (D12; Factory v0.237 lesson). */
export const PermissionRequestReport = Schema.Struct({
	sessionId: Schema.String.pipe(Schema.check(Schema.isMaxLength(256))),
	toolCallId: Schema.String.pipe(Schema.check(Schema.isMaxLength(256))),
	/** Programmatic tool name when the harness reports one (e.g. `bash`,
	 * `mcp:github.create_issue`); null when only a human title is known. */
	toolName: Schema.NullOr(
		Schema.String.pipe(Schema.check(Schema.isMaxLength(256))),
	),
	title: Schema.NullOr(
		Schema.String.pipe(Schema.check(Schema.isMaxLength(512))),
	),
	options: Schema.Array(
		Schema.Struct({
			optionId: Schema.String.pipe(Schema.check(Schema.isMaxLength(256))),
			name: Schema.String.pipe(Schema.check(Schema.isMaxLength(256))),
			kind: Schema.String.pipe(Schema.check(Schema.isMaxLength(64))),
		}),
	).pipe(Schema.check(Schema.isMaxLength(32))),
});
export type PermissionRequestReport = typeof PermissionRequestReport.Type;

// ── operator surface ────────────────────────────────────────────────────────
export const BUDGET_WINDOWS = ["daily", "weekly", "monthly"] as const;
export type BudgetWindow = (typeof BUDGET_WINDOWS)[number];
export const BUDGET_SCOPES = ["org", "agent", "node"] as const;
export type BudgetScope = (typeof BUDGET_SCOPES)[number];

/** Money ceiling on a budget: amount + ISO-4217 currency. */
export const BudgetCost = Schema.Struct({
	amount: Schema.Number.pipe(
		Schema.check(Schema.isGreaterThan(0), Schema.isFinite()),
	),
	currency: Schema.String.pipe(
		Schema.check(Schema.isPattern(/^[A-Z]{3}$/), Schema.isMaxLength(3)),
	),
});
export type BudgetCost = typeof BudgetCost.Type;

export const CreateBudget = Schema.Struct({
	scope: Schema.Literals([...BUDGET_SCOPES]),
	agentId: Schema.optional(Id),
	nodeId: Schema.optional(Id),
	window: Schema.Literals([...BUDGET_WINDOWS]),
	/** Token ceiling for the window; at least one ceiling must be set. */
	ceilingTokens: Schema.optional(
		Schema.Number.pipe(
			Schema.check(Schema.isGreaterThan(0), Schema.isFinite()),
		),
	),
	ceilingCost: Schema.optional(BudgetCost),
});
export type CreateBudget = typeof CreateBudget.Type;

export const UpdateBudget = Schema.Struct({
	window: Schema.optional(Schema.Literals([...BUDGET_WINDOWS])),
	ceilingTokens: Schema.optional(
		Schema.NullOr(
			Schema.Number.pipe(
				Schema.check(Schema.isGreaterThan(0), Schema.isFinite()),
			),
		),
	),
	ceilingCost: Schema.optional(Schema.NullOr(BudgetCost)),
});
export type UpdateBudget = typeof UpdateBudget.Type;

export const CreateNode = Schema.Struct({ name: Name });
export const CreateAgent = Schema.Struct({
	name: Name,
	nodeId: Id,
	harness: Name,
	model: Schema.optional(
		Schema.NonEmptyString.pipe(Schema.check(Schema.isMaxLength(200))),
	),
	instructions: Schema.String.pipe(
		Schema.check(Schema.isMaxLength(20000)),
		Schema.withDecodingDefaultType(Effect.sync(() => "")),
	),
	mcpServers: Schema.Array(McpServer).pipe(
		Schema.withDecodingDefaultType(Effect.sync(() => [] as Array<McpServer>)),
	),
	permissionPolicy: Schema.optional(PermissionPolicy),
});
export type CreateAgent = typeof CreateAgent.Type;
export const CreateTask = Schema.Struct({
	agentId: Id,
	prompt: Schema.NonEmptyString.pipe(Schema.check(Schema.isMaxLength(100000))),
	subjectRef: Schema.optional(
		Schema.NonEmptyString.pipe(Schema.check(Schema.isMaxLength(512))),
	),
	maxAttempts: Schema.optional(
		Schema.Int.pipe(
			Schema.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
		),
	),
});
export type CreateTask = typeof CreateTask.Type;

// ── node surface ────────────────────────────────────────────────────────────
export const Hello = Schema.Struct({
	version: Schema.String.pipe(Schema.check(Schema.isMaxLength(64))),
	harnesses: Schema.Array(Name).pipe(Schema.check(Schema.isMaxLength(64))),
});
export const Claim = Schema.Struct({
	waitMs: Schema.Int.pipe(
		Schema.check(Schema.isBetween({ minimum: 0, maximum: 30000 })),
		Schema.withDecodingDefaultType(Effect.sync(() => 0)),
	),
});
export const Attempt = Schema.Struct({
	attempt: Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0))),
});
// ── per-attempt context receipt (NEVR-624) ──────────────────────────────────

/** What a receipt row can name (NEVR-624): the three seed strings the node
 * composes, the config a session launches, and the growth seams. `file` and
 * `other` are reserved for ACP growth (NEVR-309) — nothing emits them yet. */
export const CONTEXT_RECEIPT_KINDS = [
	"instructions",
	"prompt",
	"resume-digest",
	"mcp-server",
	"file",
	"other",
] as const;
export type ContextReceiptKind = (typeof CONTEXT_RECEIPT_KINDS)[number];

/** How the source reached the runtime: `inline` = composed into the wire
 * prompt; `reference` = handed over as config the harness launches. */
export const CONTEXT_RECEIPT_DELIVERIES = ["inline", "reference"] as const;
export type ContextReceiptDelivery =
	(typeof CONTEXT_RECEIPT_DELIVERIES)[number];

/** How sure the plane is the runtime loaded the source: `seeded` = composed
 * into the seed string (instructions/prompt/resume digest); `referenced` =
 * delivered as launch config (MCP servers); `unknown` = future sources whose
 * delivery the node cannot vouch for. */
export const CONTEXT_RECEIPT_CONFIDENCES = [
	"seeded",
	"referenced",
	"unknown",
] as const;
export type ContextReceiptConfidence =
	(typeof CONTEXT_RECEIPT_CONFIDENCES)[number];

/** One context source, as metadata only (NEVR-624): sizes and a 12-char
 * SHA-256 prefix identify WHAT reached the runtime without carrying it — no
 * content field, no MCP commands/URLs/env. Decode at the ingest seam is
 * CONSTRUCTING (scope-roots (b)-line idiom): body-supplied excess keys are
 * dropped before `store.start()` runs, so a content field cannot round-trip
 * even if a caller adds one. Pinned by the metadata-only negative control in
 * tests/bun/context-receipt.test.ts. */
export const ContextReceiptRow = Schema.Struct({
	kind: Schema.Literals([...CONTEXT_RECEIPT_KINDS]),
	name: Schema.NonEmptyString.pipe(Schema.check(Schema.isMaxLength(256))),
	bytes: Schema.Int.pipe(
		Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isFinite()),
	),
	sha256: Schema.String.pipe(Schema.check(Schema.isPattern(/^[0-9a-f]{12}$/))),
	delivery: Schema.Literals([...CONTEXT_RECEIPT_DELIVERIES]),
	confidence: Schema.Literals([...CONTEXT_RECEIPT_CONFIDENCES]),
});
export type ContextReceiptRow = typeof ContextReceiptRow.Type;

export const Start = Schema.Struct({
	attempt: Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0))),
	nativeSessionId: Schema.optional(
		Schema.String.pipe(Schema.check(Schema.isMaxLength(256))),
	),
	/** Per-attempt context receipt (NEVR-624, Multica #10426 pattern):
	 * one row per context source the node composed for this attempt —
	 * METADATA ONLY (kind, name, size, 12-char SHA-256 prefix, delivery,
	 * confidence). Absent = a node that predates receipts. */
	contextReceipt: Schema.optional(
		Schema.Array(ContextReceiptRow).pipe(Schema.check(Schema.isMaxLength(64))),
	),
});
export const Item = Schema.Struct({
	seq: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
	kind: ItemKind,
	body: Schema.Unknown,
	occurredAt: Schema.String,
});
export type Item = typeof Item.Type;
export const Items = Schema.Struct({
	attempt: Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0))),
	items: Schema.Array(Item).pipe(Schema.check(Schema.isMaxLength(500))),
});
/** Harness-reported usage for one run attempt (ACP `usage` is cumulative for
 * the session; the plane records numbers, never invents them — where the
 * harness reports only tokens, cost stays absent). */
export const Usage = Schema.Struct({
	tokensTotal: Schema.optional(
		Schema.Number.pipe(
			Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isFinite()),
		),
	),
	tokensIn: Schema.optional(
		Schema.Number.pipe(
			Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isFinite()),
		),
	),
	tokensOut: Schema.optional(
		Schema.Number.pipe(
			Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isFinite()),
		),
	),
	thoughtTokens: Schema.optional(
		Schema.NullOr(
			Schema.Number.pipe(
				Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isFinite()),
			),
		),
	),
	cachedReadTokens: Schema.optional(
		Schema.NullOr(
			Schema.Number.pipe(
				Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isFinite()),
			),
		),
	),
	cachedWriteTokens: Schema.optional(
		Schema.NullOr(
			Schema.Number.pipe(
				Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isFinite()),
			),
		),
	),
	/** Cumulative session cost when the harness reports one. */
	costAmount: Schema.optional(
		Schema.Number.pipe(
			Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isFinite()),
		),
	),
	costCurrency: Schema.optional(
		Schema.String.pipe(
			Schema.check(Schema.isPattern(/^[A-Z]{3}$/), Schema.isMaxLength(3)),
		),
	),
});
export type Usage = typeof Usage.Type;

/** One durable push fact observed in the run's workdir (NEVR-199): commit
 * authorship is spoofable free text; the push event is the attribution the
 * plane keeps. Populated by stellarc-node from the harness workdir's git
 * remote-tracking reflogs at finish — no GitHub API at this stage. */
export const Push = Schema.Struct({
	commitSha: Schema.String.pipe(
		Schema.check(Schema.isPattern(/^[0-9a-f]{40}$/)),
	),
	ref: Schema.NonEmptyString.pipe(Schema.check(Schema.isMaxLength(256))),
	remote: Schema.NonEmptyString.pipe(Schema.check(Schema.isMaxLength(512))),
	pushedAt: Schema.String,
});
export type Push = typeof Push.Type;

/** Fields `Finish` and its wire twin `FinishWire` share verbatim; failureCode
 * is the one axis they differ on (closed union vs free bounded string), so
 * the twin cannot drift from the canonical schema. */
const FINISH_FIELDS = {
	attempt: Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0))),
	outcome: Schema.Literals(["completed", "cancelled", "failed"]),
	stopReason: Schema.optional(
		Schema.String.pipe(Schema.check(Schema.isMaxLength(64))),
	),
	failureMessage: Schema.optional(
		Schema.String.pipe(Schema.check(Schema.isMaxLength(4000))),
	),
	/** Harness-reported token/cost totals for this attempt (ACP
	 * `PromptResponse.usage`, UNSTABLE but SDK-typed). */
	usage: Schema.optional(Usage),
	/** Commits the run's workdir pushed to git remotes during this attempt.
	 * Absent or empty when nothing was pushed (NEVR-199). */
	pushes: Schema.optional(
		Schema.Array(Push).pipe(Schema.check(Schema.isMaxLength(200))),
	),
};

export const Finish = Schema.Struct({
	...FINISH_FIELDS,
	failureCode: Schema.optional(FailureCode),
});
export type Finish = typeof Finish.Type;

/** Runtime guard for the closed failure-code union. */
export const isFailureCode = (code: string): code is FailureCode =>
	(FAILURE_CODES as readonly string[]).includes(code);

/** Finish as it arrives on the WIRE (NEVR-951): identical to `Finish`
 * except `failureCode` is a free bounded string, so a node newer than the
 * plane can POST a code this build has never heard of without failing the
 * decode. Paseo #11895's law: a closed enum at a protocol boundary breaks
 * version skew — the rejected outcome never lands, and the task eventually
 * reaps as `platform.lease_expired`, misattributed. Only the finish ingest
 * decodes against this twin; every other consumer keeps the closed
 * `Finish`, and the shared field schemas cannot drift because both are
 * spread from FINISH_FIELDS. */
export const FinishWire = Schema.Struct({
	...FINISH_FIELDS,
	failureCode: Schema.optional(
		Schema.String.pipe(Schema.check(Schema.isMaxLength(64))),
	),
});
export type FinishWire = typeof FinishWire.Type;

/** Degrade an ingested finish report (NEVR-951): known codes pass through
 * unchanged; an unknown code becomes the named terminal fallback
 * `agent_error.prompt_failed` with the raw code preserved in
 * failureMessage, so plane/node version skew never breaks the finish POST
 * and never misattributes to `lease_expired`. Terminal by construction: the
 * plane does not know an unknown code's retry semantics, and
 * `RESUMABLE_FAILURE_CODES` stays exactly the four admitted codes — an
 * unknown code can never silently requeue. */
export const degradeFinish = (wire: FinishWire): Finish => {
	const { failureCode, ...fields } = wire;
	if (failureCode === undefined) return fields;
	if (isFailureCode(failureCode)) return { ...fields, failureCode };
	const base = `unknown failure code \`${failureCode}\` from node`;
	return {
		...fields,
		failureCode: "agent_error.prompt_failed",
		failureMessage: (fields.failureMessage
			? `${base}: ${fields.failureMessage}`
			: base
		).slice(0, 4000),
	};
};

/** Node → plane: a non-allowlisted permission request parked the task. The
 * plane flips the task to needs_permission (no attempt burn, no failure_code,
 * lease and native session preserved) and waits for an operator verdict. */
export const PermissionPark = Schema.Struct({
	attempt: Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0))),
	request: PermissionRequestReport,
});
export type PermissionPark = typeof PermissionPark.Type;

/** Operator → plane: the human verdict on a parked permission request. Grant
 * resumes the held session on the same attempt; deny fails the task with
 * agent_error.permission_denied and is never retried. */
export const PermissionDecision = Schema.Struct({
	decision: Schema.Literals(["grant", "deny"]),
});
export type PermissionDecision = typeof PermissionDecision.Type;

/** What a node receives on claim: everything needed to drive the harness. */
export interface TaskDescriptor {
	readonly id: string;
	readonly org: string;
	readonly attempt: number;
	readonly prompt: string;
	readonly subjectRef: string | null;
	readonly leaseMs: number;
	/** Present when this attempt continues a prior one (NEVR-415): the prior
	 * attempt's transcript, replay-capped, to seed the new session. Absent on
	 * fresh attempts, on agent_error.* retries (the transcript may be the
	 * poison), and on platform.* codes not yet admitted per-code. */
	readonly resume?: TaskResume;
	readonly agent: {
		readonly id: string;
		readonly name: string;
		readonly harness: string;
		readonly model: string | null;
		readonly instructions: string;
		readonly mcpServers: ReadonlyArray<McpServer>;
		/** Null preserves the legacy allow-once behaviour. */
		readonly permissionPolicy: PermissionPolicy | null;
	};
}

/** Per-item rendered-digest cap (NEVR-415): the node's resume renderer clips
 * every digest line's payload to this many chars, and the plane's replay
 * budget counts each item at its RENDERED size (clip + line overhead), so the
 * wire never ships budget for bytes the prompt will discard. Shared here so
 * the renderer and the budget cannot drift apart. */
export const RESUME_ITEM_RENDER_CAP = 1500;

/** One prior-attempt transcript item carried in a TaskDescriptor.resume. */
export interface ResumeItem {
	readonly seq: number;
	readonly kind: ItemKind;
	readonly body: unknown;
	readonly occurredAt: string;
}

/** Attempt-continuity payload (NEVR-415): what the plane knows about the
 * attempt a platform.lease_expired retry continues. `items` is the resume
 * CHAIN's transcript — the dead attempt plus every earlier attempt its
 * `resumed_from` markers link, back to the chain's fresh root — oldest-first,
 * already capped to the replay token budget (tail kept — the freshest context
 * is where the interrupted work stopped); `omitted` counts replayable items
 * dropped from the head to fit. `fromAttempt` names only the immediately
 * prior attempt; the chain's seams show up as `resumed_from` items inside
 * `items`. */
export interface TaskResume {
	readonly fromAttempt: number;
	readonly failureCode: FailureCode;
	readonly items: ReadonlyArray<ResumeItem>;
	readonly omitted: number;
}

export const TASK_STATUSES = [
	"queued",
	"claimed",
	"running",
	"completed",
	"failed",
	"cancelled",
	/** Parked by an exhausted budget: excluded from claims, no attempt burn, no
	 * failure_code; resumable on window reset (claim loop retries) or an admin
	 * raise. A platform-shaped condition, never agent_error.*. */
	"budget_exhausted",
	/** Parked by a non-allowlisted permission request (NEVR-198): excluded
	 * from claims, no attempt burn, no failure_code. The node keeps the lease
	 * and holds the native session open; an operator grant resumes the same
	 * attempt in place, a deny fails with agent_error.permission_denied. */
	"needs_permission",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
