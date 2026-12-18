import { createHash } from "node:crypto";
import type { AnySpan } from "effect/Tracer";
import type { TransactionSql } from "postgres";
import {
	Denied,
	type VerifiedIdentity,
} from "../../../packages/core-auth/src/store";
import {
	type CredentialContext,
	createOperationExecutor,
	type OperationBounds,
	type OperationIdentity,
	type OperationPlan,
	operationPreparer,
} from "./openapi-operation";
import type {
	createToolApprovals,
	FrozenIdentity,
	GatewayStore,
} from "./tool-approval";

export type WriteOutcome = "succeeded" | "failed" | "outcome_unknown";

/** What `resume` tells the caller. Every state a durable approval can be in
 * has exactly one answer; nothing here reveals another caller's request. */
export type ResumeResult =
	| {
			status: "pending";
			requestId: string;
			expiresAt: string;
			invocation: unknown;
	  }
	| { status: "denied" }
	| { status: "cancelled" }
	| { status: "unavailable"; reason: string }
	| { status: "busy" }
	| { status: "outcome-unknown"; warning: string }
	| { status: "failed" }
	| { status: "completed"; value: unknown };

const defaultLimits: OperationBounds = {
	requestBytes: 2048,
	responseBytes: 2048,
	timeoutMillis: 5000,
};
const settleChoice = {
	succeeded: "completed",
	failed: "failed",
	outcome_unknown: "interrupted",
} as const;
const unknownWarning =
	"The change may or may not have been made. It was not retried. Check the current state with a read before doing anything else.";

type Credential = string | VerifiedIdentity;
type DispatchOptions = {
	/** Pre-claim cancellation only: it can stop the wait for the claim, never
	 * a dispatch whose claim has committed. */
	signal?: AbortSignal;
	trace?: string;
	/** Asks an issuer identity its live decision again (outside the claim's
	 * lock). Defaults to the constructor's `recheck`. */
	recheck?: (
		identity: VerifiedIdentity,
		signal: AbortSignal,
	) => Promise<Credential>;
};

// One approval-gated operation: enqueue a frozen request, then dispatch it
// once after a human (or the explicitly opted-in agent) accepts.
export function approvedWrite(
	store: GatewayStore,
	approvals: ReturnType<typeof createToolApprovals>,
	config: {
		org: string;
		scope: string;
		connection: string;
		name: string;
		plan: OperationPlan;
		resolveCredential: (
			handle: string,
			signal: AbortSignal,
			ctx?: CredentialContext,
			options?: { refresh: true },
		) => Promise<string>;
		/** Per-user upstream connection (S6). When set, the approval binding
		 * covers the caller's own connection `(id, identity_version)` instead of
		 * the static `connection`, and dispatch re-reads the live row inside the
		 * claim transaction: not active, not owned, or a different identity means
		 * the claim is refused before any dispatch. Refresh never moves it. */
		perUser?: {
			link: (
				who: CredentialContext,
			) => Promise<{ binding: string; mailbox: string } | undefined>;
			live: (
				tx: TransactionSql,
				who: CredentialContext,
			) => Promise<string | undefined>;
		};
		/** Decision-relevant scalars the approver must see (recipients, a
		 * message id), derived from the frozen args by host code. Values are
		 * clipped; message text and subject are never offered here. */
		detail?: (args: unknown) => Record<string, string>;
		/** Host-owned wire shaping of the approved body (see executor hooks). */
		wireBody?: (
			operation: string,
			body: string | undefined,
			ctx?: CredentialContext,
		) => Promise<string | undefined>;
		/** Asks an issuer identity its live decision again. Called before the
		 * claim takes its lock; the locked recheck sees only what it returns. */
		recheck?: (
			identity: VerifiedIdentity,
			signal: AbortSignal,
		) => Promise<VerifiedIdentity>;
		/** Per-operation bounds; the claim lease must exceed `timeoutMillis`. */
		limits?: OperationBounds;
		/** Exact top-level argument keys safe to show in the approval
		 * projection. Nested object keys are themselves redacted whenever this
		 * list is present, so caller-chosen body or query keys cannot leak into
		 * the queue, console, or MCP result merely by reusing a top-level name. */
		projectionKeys?: readonly string[];
		/** Top-level keys whose SCALAR values stay visible in the approval
		 * projection (e.g. an enum method and an allowlisted route: the
		 * decision an approver must see). Only applies at depth 0. */
		projectionShow?: readonly string[];
		/** Response transform + public output check. A throw after dispatch is
		 * `outcome_unknown`: the upstream effect may already have committed. */
		finalize?: (data: unknown) => unknown;
		ttlSeconds?: number;
	},
) {
	const {
		org,
		scope,
		connection,
		name,
		plan,
		resolveCredential,
		finalize,
		perUser,
		wireBody,
		detail,
	} = config;
	const limits = config.limits ?? defaultLimits;
	const ttlSeconds = config.ttlSeconds ?? 900;
	const registry = {
		[name]: Object.freeze({
			...plan,
			credential: Object.freeze({ ...plan.credential }),
		}),
	};
	const prepare = operationPreparer(registry, limits);
	if (approvals.claimLeaseSeconds * 1000 <= limits.timeoutMillis)
		throw new Error("Approval claim lease must exceed executor deadline");
	const bind = (identity: OperationIdentity, link: string = connection) => ({
		...identity,
		binding: createHash("sha256")
			.update(JSON.stringify([scope, link, identity.binding]))
			.digest("hex"),
	});
	const plain = (value: unknown): value is Record<string, unknown> =>
		value !== null && typeof value === "object" && !Array.isArray(value);
	const projectionKeys = config.projectionKeys
		? new Set(config.projectionKeys)
		: undefined;
	const projectionShow = config.projectionShow
		? new Set(config.projectionShow)
		: undefined;
	const redact = (value: unknown, depth = 0): unknown => {
		if (Array.isArray(value))
			return value.map((item) => redact(item, depth + 1));
		if (plain(value)) {
			const projected: Record<string, unknown> = {};
			let redactedKeys = false;
			for (const [key, item] of Object.entries(value)) {
				if (!projectionKeys || (depth === 0 && projectionKeys.has(key))) {
					// PR484-R1-1: a decision-relevant scalar (method, route)
					// stays visible; everything else is redacted as before.
					projected[key] =
						depth === 0 && projectionShow?.has(key)
							? item
							: redact(item, depth + 1);
				} else redactedKeys = true;
			}
			if (redactedKeys) projected["[redacted-keys]"] = "[redacted]";
			return projected;
		}
		return "[redacted]";
	};

	async function request(
		raw: Credential,
		requestId: string,
		/** The request's span (the enqueue admission runs under it) or a bare
		 * trace id. */
		trace: string | AnySpan,
		input: unknown = {},
		delegation?: string,
	) {
		const prepared = prepare(name, input);
		if (prepared.kind === "error")
			throw new Denied(
				prepared.code === "request_too_large" ? 413 : 400,
				prepared.code,
			);
		const preview = createOperationExecutor(registry, limits, {
			resolveCredential: async () => {
				throw new Error("Preview cannot resolve credentials");
			},
			authorize: async (identity) => ({
				kind: "requiresApproval",
				binding: identity.binding,
			}),
		});
		const result = await preview.execute(name, prepared.args);
		if (
			result.kind !== "requiresApproval" ||
			result.identity.binding !== prepared.identity.binding ||
			result.identity.requestDigest !== prepared.identity.requestDigest
		)
			throw new Denied(503, "write_unavailable");
		// This admission is the enqueue run: it proves the caller held the
		// authority when the frozen request was made, and is finished the moment
		// the approval row commits so a pending approval holds no run slot.
		const { principal, subject, runId } = await store.authorize(
			raw,
			org,
			scope,
			requestId,
			trace,
			delegation,
		);
		if (!runId) throw new Denied(503, "write_unavailable");
		// Per-user connection: the caller's own, or nothing. No row is queued
		// for a caller without one, and the enqueue run is not left open.
		let link = connection;
		let mailbox: string | undefined;
		if (perUser) {
			const found = await perUser.link({
				org,
				subject,
				delegated: delegation !== undefined,
			});
			if (!found) {
				await store.finish(runId, "failed").catch(() => {});
				throw new Denied(503, "write_unavailable");
			}
			link = found.binding;
			mailbox = found.mailbox;
		}
		const projection = {
			operation: name,
			effectClass: result.identity.effectClass,
			destination: plan.fixtureLoopback
				? "loopback fixture"
				: new URL(plan.endpoint).host,
			...(mailbox === undefined ? {} : { mailbox }),
			...(detail ? detail(prepared.args) : {}),
			arguments: redact(prepared.args),
		};
		let created: Awaited<ReturnType<typeof approvals.enqueue>>;
		try {
			created = await approvals.enqueue({
				context: {
					org,
					actor: principal.id,
					subject,
					delegation,
					runId,
					request: requestId,
					trace: typeof trace === "string" ? trace : trace.traceId,
				},
				identity: bind(result.identity, link),
				projection,
				frozenArgs: prepared.args,
				ttlSeconds,
			});
		} catch (error) {
			await store.finish(runId, "failed");
			throw error;
		}
		// Committed. Past this point nothing may stop the caller learning the
		// requestId: a failure to settle the run is reconciled by the
		// maintenance loop (the row exists, so no external effect was possible).
		await store.finish(runId, "completed").catch(() => {});
		return { ...created, projection };
	}

	// Authenticates without opening a run: a resume is not new work.
	const identify = (raw: Credential, resumeRequest: string) =>
		store.authorize(raw, org, scope, resumeRequest, "", undefined, false);

	async function dispatch(
		raw: Credential,
		id: string,
		options: DispatchOptions = {},
		known?: {
			resumeRequest: string;
			principal: { id: string };
			subject: string;
		},
	): Promise<{ outcome: WriteOutcome; output?: unknown }> {
		const resumeRequest = known?.resumeRequest ?? crypto.randomUUID();
		const { principal, subject } =
			known ?? (await identify(raw, resumeRequest));
		// Read projection only. Claim still validates state and bindings under lock.
		const approval = await approvals.detail(org, id);
		if (
			approval.actor !== principal.id ||
			approval.subject !== subject ||
			approval.delegation !== null
		)
			throw new Denied(404, "not_found");
		const worker = crypto.randomUUID();
		const caller = options.signal;
		let claim: ReturnType<typeof approvals.claim> | undefined;
		let claimedIdentity: FrozenIdentity | undefined;
		let claimedLink = connection;
		const executor = createOperationExecutor(registry, limits, {
			resolveCredential,
			...(wireBody ? { wireBody } : {}),
			authorize: async (identity, phase) => {
				if (phase !== "dispatch" || !claimedIdentity)
					return { kind: "deny", binding: identity.binding };
				const frozen = bind(identity, claimedLink);
				if (
					frozen.operation !== claimedIdentity.operation ||
					frozen.revision !== claimedIdentity.revision ||
					frozen.method !== claimedIdentity.method ||
					frozen.effectClass !== claimedIdentity.effectClass ||
					frozen.requestDigest !== claimedIdentity.requestDigest ||
					frozen.binding !== claimedIdentity.binding
				)
					return { kind: "deny", binding: identity.binding };
				return { kind: "approved", binding: identity.binding };
			},
		});
		// The caller's signal is NOT passed as the executor's caller signal: that
		// one aborts the upstream fetch. It is only read inside the deferred
		// input, i.e. before the claim commits.
		const result = await executor.executeWithDeferredArgs(
			name,
			async (signal) => {
				caller?.throwIfAborted();
				// Outside the claim's lock: an issuer identity is asked its
				// live decision again, so the locked recheck never waits on
				// the issuer and never reuses an answer from the request
				// that queued this write.
				const recheck = options.recheck ?? config.recheck;
				// An issuer identity that cannot be asked again fails closed.
				if (typeof raw !== "string" && !recheck)
					throw new Denied(503, "unavailable");
				const current =
					typeof raw === "string" || !recheck
						? raw
						: await recheck(raw, signal);
				caller?.throwIfAborted();
				claim = approvals.claim(
					id,
					org,
					worker,
					async (tx, row, released) => {
						if (
							signal.aborted ||
							caller?.aborted ||
							row.runId !== approval.run_id ||
							row.actor !== principal.id ||
							row.subject !== subject ||
							row.delegation !== null ||
							row.operation !== name
						)
							return false;
						const prepared = prepare(name, released.args);
						if (prepared.kind !== "prepared") return false;
						// The live connection, read inside the claim: gone,
						// disabled, or a different mailbox fails the approval.
						let link = connection;
						if (perUser) {
							const liveLink = await perUser.live(tx, {
								org,
								subject: row.subject,
								delegated: false,
							});
							if (!liveLink) return false;
							link = liveLink;
						}
						claimedLink = link;
						const frozen = bind(prepared.identity, link);
						if (
							row.binding !== frozen.binding ||
							row.requestDigest !== frozen.requestDigest ||
							released.identity.operation !== frozen.operation ||
							released.identity.revision !== frozen.revision ||
							released.identity.method !== frozen.method ||
							released.identity.effectClass !== frozen.effectClass ||
							released.identity.requestDigest !== frozen.requestDigest ||
							released.identity.binding !== frozen.binding
						)
							return false;
						try {
							// The enqueue run is long finished: live authority is
							// checked on its own, with no run behind it.
							await store.recheckAuthority(tx, current, {
								org,
								actor: row.actor,
								subject,
								action: scope,
								request: resumeRequest,
							});
							return !signal.aborted && !caller?.aborted;
						} catch (error) {
							if (error instanceof Denied && error.status < 500) return false;
							throw error;
						}
					},
					// Only the single winner gets a dispatch run, made in the claim's
					// own transaction. A refusal there rolls the whole claim back.
					(tx, row) =>
						store.startRunInTransaction(tx, {
							org,
							actor: row.actor,
							subject: row.subject,
							action: scope,
							request: resumeRequest,
							trace: options.trace ?? "",
							recoverAfterSeconds: approvals.claimLeaseSeconds + 120,
						}),
				);
				const payload = await claim;
				claimedIdentity = payload.identity;
				return payload.args;
			},
			undefined,
			{ org, subject, delegated: false },
		);
		// Join a claim that outlived the executor's deadline. It cannot send once
		// the executor aborts, but a committed claim must still be settled.
		if (!claim) throw new Denied(503, "write_unavailable");
		const claimed = await claim;
		let outcome: WriteOutcome = "failed";
		let output: unknown;
		// Settle the dispatch run whatever happens to the report: a committed
		// deterministic report maps to completed/failed, anything else (an
		// uncertain outcome, or a report that threw because recovery already
		// classified the row) is interrupted.
		let settle: "completed" | "failed" | "interrupted" = "interrupted";
		try {
			if (result.kind === "completed") {
				try {
					output = finalize ? finalize(result.data) : result.data;
					outcome = "succeeded";
				} catch {
					// Dispatched, then the response was refused or malformed.
					outcome = "outcome_unknown";
				}
			} else
				outcome =
					result.kind === "error" && result.outcomeUnknown
						? "outcome_unknown"
						: "failed";
			await approvals.report(id, org, worker, outcome);
			settle = settleChoice[outcome];
		} finally {
			// ponytail: a failed finish keeps its persisted terminal choice (or
			// lease expiry), which store.recover() settles; it must not mask the
			// report's own error.
			if (claimed.dispatchRunId)
				await store.finish(claimed.dispatchRunId, settle).catch(() => {});
		}
		return { outcome, output };
	}

	const summarize = (row: Record<string, unknown>) => ({
		requestId: String(row.id),
		expiresAt: new Date(row.expires_at as string | Date).toISOString(),
		invocation: row.projection,
	});

	/** MCP `resume`: the one answer for this approval's current state. */
	async function outcomeOf(
		raw: Credential,
		id: string,
		options: DispatchOptions = {},
	): Promise<ResumeResult> {
		const unavailable = (reason: string): ResumeResult => ({
			status: "unavailable",
			reason,
		});
		const resumeRequest = crypto.randomUUID();
		const { principal, subject } = await identify(raw, resumeRequest);
		let row: Awaited<ReturnType<typeof approvals.detail>>;
		try {
			row = await approvals.detail(org, id);
		} catch (error) {
			if (error instanceof Denied && error.status < 500)
				return unavailable("not_found");
			throw error;
		}
		// Unknown, malformed, another caller's and a delegated approval all get
		// this one answer, before any state is revealed.
		if (
			row.actor !== principal.id ||
			row.subject !== subject ||
			row.delegation !== null
		)
			return unavailable("not_found");
		const settled = (state: string): ResumeResult | undefined => {
			if (state === "declined") return { status: "denied" };
			if (state === "cancelled") return { status: "cancelled" };
			if (state === "expired") return unavailable("expired");
			if (state === "dispatching") return { status: "busy" };
			if (state === "succeeded" || state === "failed")
				return unavailable("settled");
			if (state === "outcome_unknown")
				return { status: "outcome-unknown", warning: unknownWarning };
			return undefined;
		};
		const done = settled(row.state);
		if (done) return done;
		if (row.live !== true) return unavailable("expired");
		if (row.state === "pending")
			return { status: "pending", ...summarize(row) };
		try {
			const { outcome, output } = await dispatch(raw, id, options, {
				resumeRequest,
				principal,
				subject,
			});
			if (outcome === "succeeded")
				return { status: "completed", value: output };
			if (outcome === "failed") return { status: "failed" };
			return { status: "outcome-unknown", warning: unknownWarning };
		} catch (error) {
			if (!(error instanceof Denied) || error.status >= 500) throw error;
			if (error.reason === "expired") return unavailable("expired");
			// A racing resume won the claim: busy while it runs, its outcome after.
			const now = await approvals.detail(org, id).catch(() => undefined);
			return (now && settled(now.state)) || unavailable("unavailable");
		}
	}

	return {
		scope,
		name,
		request,
		dispatch,
		outcomeOf,
		async resume(raw: Credential, id: string, ...supplied: unknown[]) {
			if (supplied.length) throw new Denied(400, "resume_args_rejected");
			return (await dispatch(raw, id)).outcome;
		},
	};
}
