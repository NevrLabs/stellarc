import { createHash } from "node:crypto";
import {
	Denied,
	type VerifiedIdentity,
} from "../../../packages/core-auth/src/store";
import {
	createOperationExecutor,
	type OperationIdentity,
	type OperationPlan,
	operationPreparer,
} from "./openapi-operation";
import type {
	createToolApprovals,
	FrozenIdentity,
	GatewayStore,
} from "./tool-approval";

// First write is intentionally fixture-only. It can never resolve a production
// destination or credential.
export function approvedWrite(
	store: GatewayStore,
	approvals: ReturnType<typeof createToolApprovals>,
	config: {
		org: string;
		scope: string;
		connection: string;
		name: string;
		plan: OperationPlan;
		resolveCredential: (handle: string, signal: AbortSignal) => Promise<string>;
		/** Asks an issuer identity its live decision again. Called before the
		 * claim takes its lock; the locked recheck sees only what it returns. */
		recheck: (
			identity: VerifiedIdentity,
			signal: AbortSignal,
		) => Promise<VerifiedIdentity>;
	},
) {
	const { org, scope, connection, name, plan, resolveCredential, recheck } =
		config;
	if (plan.fixtureLoopback !== true || plan.method !== "POST")
		throw new Error("Expected a fixed loopback write fixture");
	const registry = {
		[name]: Object.freeze({
			...plan,
			credential: Object.freeze({ ...plan.credential }),
		}),
	};
	const limits = {
		requestBytes: 2048,
		responseBytes: 2048,
		timeoutMillis: 5000,
	};
	const prepare = operationPreparer(registry, limits);
	if (approvals.claimLeaseSeconds * 1000 <= limits.timeoutMillis)
		throw new Error("Approval claim lease must exceed executor deadline");
	const bind = (identity: OperationIdentity) => ({
		...identity,
		binding: createHash("sha256")
			.update(JSON.stringify([scope, connection, identity.binding]))
			.digest("hex"),
	});
	const plain = (value: unknown): value is Record<string, unknown> =>
		value !== null && typeof value === "object" && !Array.isArray(value);
	const redact = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map((item) => redact(item));
		if (plain(value))
			return Object.fromEntries(
				Object.entries(value).map(([key, item]) => [key, redact(item)]),
			);
		return "[redacted]";
	};
	return {
		async request(
			raw: string | VerifiedIdentity,
			request: string,
			trace: string,
			input: unknown = {},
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
			const { principal, subject, runId } = await store.authorize(
				raw,
				org,
				scope,
				request,
				trace,
			);
			if (!runId) throw new Denied(503, "write_unavailable");
			try {
				return await approvals.enqueue({
					context: { org, actor: principal.id, subject, runId, request, trace },
					identity: bind(result.identity),
					projection: {
						operation: name,
						effectClass: result.identity.effectClass,
						destination: "loopback fixture",
						arguments: redact(prepared.args),
					},
					frozenArgs: prepared.args,
					ttlSeconds: 60,
				});
			} catch (error) {
				await store.finish(runId, "failed");
				throw error;
			}
		},
		async resume(
			raw: string | VerifiedIdentity,
			id: string,
			...supplied: unknown[]
		) {
			if (supplied.length) throw new Denied(400, "resume_args_rejected");
			const { principal, subject } = await store.authorize(
				raw,
				org,
				scope,
				crypto.randomUUID(),
				"",
				undefined,
				false,
			);
			// Read projection only. Claim still validates state and bindings under lock.
			const approval = await approvals.detail(org, id);
			if (
				approval.actor !== principal.id ||
				approval.subject !== subject ||
				approval.delegation !== null
			)
				throw new Denied(404, "not_found");
			const worker = crypto.randomUUID();
			let claim: ReturnType<typeof approvals.claim> | undefined;
			let claimedIdentity: FrozenIdentity | undefined;
			const executor = createOperationExecutor(registry, limits, {
				resolveCredential,
				authorize: async (identity, phase) => {
					if (phase !== "dispatch" || !claimedIdentity)
						return { kind: "deny", binding: identity.binding };
					const frozen = bind(identity);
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
			const result = await executor.executeWithDeferredArgs(
				name,
				async (signal) => {
					// Outside the claim's lock: an issuer identity is asked its
					// live decision again, so the locked recheck never waits on
					// the issuer and never reuses an answer from the request
					// that queued this write.
					const current =
						typeof raw === "string" ? raw : await recheck(raw, signal);
					claim = approvals.claim(
						id,
						org,
						worker,
						async (tx, row, released) => {
							if (
								signal.aborted ||
								row.runId !== approval.run_id ||
								row.actor !== principal.id ||
								row.subject !== subject ||
								row.delegation !== null ||
								row.operation !== name
							)
								return false;
							const prepared = prepare(name, released.args);
							if (prepared.kind !== "prepared") return false;
							const frozen = bind(prepared.identity);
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
							const [run] =
								await tx`SELECT request FROM gw_run WHERE id=${row.runId}`;
							if (!run) return false;
							try {
								await store.recheckRun(tx, current, {
									runId: row.runId,
									org,
									actor: row.actor,
									subject,
									action: scope,
									request: run.request,
								});
								return !signal.aborted;
							} catch (error) {
								if (error instanceof Denied && error.status < 500) return false;
								throw error;
							}
						},
					);
					const payload = await claim;
					claimedIdentity = payload.identity;
					return payload.args;
				},
			);
			// Join a claim that outlived the executor's deadline. It cannot send once
			// the executor aborts, but a committed claim must still be settled.
			if (!claim) throw new Denied(503, "write_unavailable");
			const claimed = await claim;
			const outcome =
				result.kind === "completed"
					? "succeeded"
					: result.kind === "error" && result.outcomeUnknown
						? "outcome_unknown"
						: "failed";
			await approvals.report(id, org, worker, outcome);
			await store.finish(
				claimed.context.runId,
				outcome === "succeeded"
					? "completed"
					: outcome === "outcome_unknown"
						? "interrupted"
						: "failed",
			);
			return outcome;
		},
	};
}
