import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import postgres from "postgres";
import {
	Denied,
	gatewaySchema,
	gatewayStore,
} from "../../../packages/core-auth/src/store";
import { toolApprovalSchema } from "../../../packages/core-auth/src/tool-approval-schema";
import {
	type ClaimRecheck,
	createToolApprovals,
	type FrozenIdentity,
	type GatewayStore,
} from "./tool-approval";

// Fixture key handle only: derived bytes, never real key material.
const fixtureKey = () =>
	createHash("sha256").update("fixture-approval-key-handle").digest();
const bounds = {
	maxPayloadBytes: 2048,
	maxProjectionBytes: 1024,
	maxPendingPerOrg: 64,
	claimLeaseSeconds: 3,
};
const smallBounds = { ...bounds, maxPendingPerOrg: 2 };
const human = "human";
const humanBeta = "human-beta";
const rejects = async (promise: Promise<unknown>, reason: string) =>
	assert.rejects(promise, (error: unknown) => {
		assert.ok(error instanceof Error, `expected Denied for ${reason}`);
		assert.equal((error as { reason?: string }).reason, reason);
		return true;
	});

// Separate worker processes exercise real cross-process claim contention.
if (process.argv[2] === "claim-worker") {
	const workerDsn = process.env.SPIKE_RUNTIME_DSN;
	if (typeof workerDsn !== "string" || !workerDsn)
		throw new Error("SPIKE_RUNTIME_DSN required");
	const workerSql = postgres(workerDsn, {
		max: 1,
		onnotice: () => {},
	});
	try {
		const worker = createToolApprovals(
			gatewayStore(workerSql),
			fixtureKey(),
			bounds,
		);
		const name = `worker-${process.argv[4]}`;
		try {
			const claimId = process.argv[3];
			if (typeof claimId !== "string") throw new Error("claim id required");
			const payload = await worker.claim(
				claimId,
				"alpha",
				name,
				async () => true,
			);
			console.log(`CLAIMED ${(payload.args as { marker: string }).marker}`);
			if (process.env.WORKER_HOLD) {
				await new Promise(() => {
					setInterval(() => {}, 1000);
				});
			}
		} catch (error) {
			console.log(`DENIED ${(error as { reason?: string }).reason ?? "error"}`);
		}
	} finally {
		await workerSql.end();
	}
	process.exit(0);
}

// Fresh disposable PG only; runtime role exercises real grants.
const ownerDsn = process.env.SPIKE_OWNER_DSN;
if (typeof ownerDsn !== "string" || !ownerDsn)
	throw new Error("SPIKE_OWNER_DSN required");
const owner = postgres(ownerDsn, {
	max: 4,
	onnotice: () => {},
});
await owner.unsafe(gatewaySchema);
await owner.unsafe(toolApprovalSchema);
await gatewayStore(owner).bootstrap(human, "approved-sub", "alpha");
await gatewayStore(owner).bootstrap(humanBeta, "approved-beta-sub", "beta");
await owner`CREATE ROLE gateway_runtime LOGIN PASSWORD 'disposable-only'`;
await owner`GRANT USAGE ON SCHEMA public TO gateway_runtime`;
await owner`GRANT SELECT,INSERT,UPDATE ON gw_principal,gw_credential,gw_delegation,gw_run,gw_audit_state,gw_tool_approval TO gateway_runtime`;
await owner`GRANT SELECT ON gw_installation TO gateway_runtime`;
await owner`GRANT SELECT,INSERT ON gw_audit TO gateway_runtime`;
const runtimeDsn = process.env.SPIKE_RUNTIME_DSN;
if (typeof runtimeDsn !== "string" || !runtimeDsn)
	throw new Error("SPIKE_RUNTIME_DSN required");
const sql = postgres(runtimeDsn, {
	max: 4,
	onnotice: () => {},
});
const store = gatewayStore(sql);
const approvals = createToolApprovals(store, fixtureKey(), bounds);
// Council R2 regression groups (reg-f*) use a 1s claim lease so recovery
// classification needs only a ~1.3s semantic lease-expiry wait. Every other
// bound is identical; claim/report behavior does not depend on the lease.
const tightLease = { ...bounds, claimLeaseSeconds: 1 };
const tightApprovals = createToolApprovals(store, fixtureKey(), tightLease);
const agent = await store.createAgent(human, ["mcp:status"]);
const agentCred = await store.issue(human, agent);
const betaAgent = await store.createAgent(humanBeta, ["mcp:status"]);
const betaCred = await store.issue(humanBeta, betaAgent);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
let sequence = 0;
const frozenArgs = () => ({
	to: ["fixture@example.invalid"],
	text: "fixture-frozen-args-never-leak",
	marker: `MARK-${++sequence}`,
});
const identityOf = (args: unknown): FrozenIdentity => ({
	operation: "resend-emails",
	revision: "r1",
	method: "POST",
	effectClass: "irreversible",
	binding: sha(JSON.stringify(["fixture-config", args])),
	requestDigest: sha(JSON.stringify(["fixture-request", args])),
});
// enqueue() keeps `args` a general unknown payload (the production contract).
// Groups that read the fixture text/marker must narrow to that shape first —
// the predicate is a real runtime check, not a cast over the payload.
const isFixtureArgs = (
	value: unknown,
): value is { text: string; marker: string } =>
	typeof value === "object" &&
	value !== null &&
	typeof (value as { text?: unknown }).text === "string" &&
	typeof (value as { marker?: unknown }).marker === "string";
async function enqueue(options?: {
	ttlSeconds?: number;
	args?: unknown;
	bounds?: typeof bounds;
	org?: "alpha" | "beta";
}) {
	const org = options?.org ?? "alpha";
	const credential = org === "alpha" ? agentCred.raw : betaCred.raw;
	const label = `approval-${++sequence}`;
	const admitted = await store.authorize(
		credential,
		org,
		"mcp:status",
		label,
		"trace-approval",
	);
	const args = options?.args ?? frozenArgs();
	const identity = identityOf(args);
	const created = await (options?.bounds
		? createToolApprovals(store, fixtureKey(), options.bounds)
		: approvals
	).enqueue({
		context: {
			org,
			actor: admitted.principal.id,
			subject: admitted.subject,
			runId: admitted.runId as string,
			request: label,
			trace: "trace-approval",
		},
		identity,
		projection: {
			operation: identity.operation,
			effectClass: identity.effectClass,
			recipients: 1,
		},
		frozenArgs: args,
		ttlSeconds: options?.ttlSeconds ?? 3600,
	});
	return { id: created.id, args, identity };
}
const row = async (id: string) =>
	(await owner`SELECT * FROM gw_tool_approval WHERE id=${id}`)[0];
const checks: string[] = [];
const reds: string[] = [];
// Council R2 F4 repair: one deferred run must surface every defect group, not
// only the first failing assertion. Each group records PASS or RED and the
// script exits nonzero when any group is RED. Groups that mutate security
// state (grants, principal enablement) must restore it in finally so a RED
// cannot poison later groups.
const attempt = async (name: string, fn: () => Promise<void>) => {
	try {
		await fn();
		checks.push(name);
		console.log(`PASS ${name}`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		reds.push(`${name}: ${message}`);
		console.log(`RED ${name}: ${message}`);
	}
};
const spawnWorkers = async (count: number, id: string, hold = false) =>
	Promise.all(
		Array.from({ length: count }, (_, n) =>
			(async () => {
				const child = Bun.spawn(
					[process.execPath, import.meta.path, "claim-worker", id, `${n}`],
					{
						stdout: "pipe",
						stderr: "pipe",
						env: hold ? { ...process.env, WORKER_HOLD: "1" } : process.env,
					},
				);
				const text = await new Response(child.stdout).text();
				await child.exited;
				return text.trim();
			})(),
		),
	);
const holdWorker = async (id: string) => {
	const child = Bun.spawn(
		[process.execPath, import.meta.path, "claim-worker", id, "0"],
		{
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, WORKER_HOLD: "1" },
		},
	);
	const reader = child.stdout.getReader();
	const { value } = await reader.read();
	return { child, text: new TextDecoder().decode(value).trim() };
};
// DB-state barrier observation (council R2 F2): a pool is provably past
// candidate selection / queued on the global advisory lock once pg_locks shows
// it waiting. Hoisted from the claim-race group for reuse by reg-f* groups.
const waiting = async (name: string) => {
	for (let n = 0; n < 1000; n++) {
		const rows =
			await owner`SELECT 1 FROM pg_stat_activity a JOIN pg_locks l ON l.pid=a.pid WHERE a.application_name=${name} AND l.locktype='advisory' AND NOT l.granted`;
		if (rows.length) return;
	}
	throw new Error(`Missing DB lock barrier: ${name}`);
};
// Council R8 N1 regression support: hold a claim recheck open until the
// database itself observes the deadline — a bounded poll on the claim's own
// transaction connection, so the crossing is DB-observed rather than a
// guessed local sleep.
const dbPastExpiry = async (tx: Parameters<ClaimRecheck>[0], id: string) => {
	for (let n = 0; n < 500; n++) {
		const [obs] =
			await tx`SELECT (clock_timestamp() > expires_at) AS past FROM gw_tool_approval WHERE id=${id}`;
		if (obs && obs.past === true) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error("DB never observed expiry within the bounded window");
};
try {
	await attempt(
		"enqueue-encrypts-frozen-args-separately-from-projection",
		async () => {
			const { id, args, identity } = await enqueue();
			assert.ok(isFixtureArgs(args), "default fixture args carry text+marker");
			const stored = await row(id);
			assert.equal(stored.state, "pending");
			assert.equal(stored.org, "alpha");
			assert.equal(stored.binding, identity.binding);
			assert.equal(stored.request_digest, identity.requestDigest);
			const envelope = String(stored.envelope);
			assert.ok(!envelope.includes(args.text));
			assert.ok(!envelope.includes(args.marker));
			assert.match(envelope, /"alg":"aes-256-gcm"/);
			assert.deepEqual(stored.projection, {
				operation: identity.operation,
				effectClass: identity.effectClass,
				recipients: 1,
			});
			assert.ok(new Date(stored.expires_at).getTime() > Date.now());
			const [audited] =
				await owner`SELECT kind,actor,subject,payload FROM gw_audit WHERE kind='tool.approval.enqueue' AND payload->>'approval'=${id}`;
			assert.equal(audited.actor, agent);
			assert.equal(audited.payload.run, String(stored.run_id));
			assert.ok(!JSON.stringify(audited).includes(args.text));
		},
	);
	await attempt("an-org-that-differs-in-case-is-another", async () => {
		const { id } = await enqueue();
		assert.deepEqual((await approvals.queue("Alpha", { all: true })).rows, []);
		await rejects(approvals.detail("Alpha", id), "not_found");
		await rejects(approvals.systemCancel(id, "Alpha"), "not_found");
		await rejects(
			approvals.decide(id, "Alpha", human, "accept", "browser"),
			"human_required",
		);
		await rejects(
			approvals.claim(id, "Alpha", "worker", async () => true),
			"not_found",
		);
		assert.equal((await row(id)).state, "pending");
		await approvals.systemCancel(id, "alpha");
	});
	await attempt("enqueue-bounds-payload-projection-ttl-context", async () => {
		const good = await enqueue();
		await rejects(
			approvals.enqueue({
				context: {
					org: "alpha",
					actor: agent,
					subject: agent,
					runId: crypto.randomUUID(),
					request: "bounds",
					trace: "",
				},
				identity: identityOf(frozenArgs()),
				projection: { operation: "resend-emails" },
				frozenArgs: { text: "x".repeat(4096) },
				ttlSeconds: 3600,
			}),
			"request_too_large",
		);
		await rejects(
			approvals.enqueue({
				context: {
					org: "alpha",
					actor: agent,
					subject: agent,
					runId: crypto.randomUUID(),
					request: "bounds",
					trace: "",
				},
				identity: identityOf(frozenArgs()),
				projection: { blob: "y".repeat(2048) },
				frozenArgs: { text: "ok" },
				ttlSeconds: 3600,
			}),
			"projection_too_large",
		);
		for (const ttlSeconds of [0, 86401, 1.5]) {
			await rejects(
				approvals.enqueue({
					context: {
						org: "alpha",
						actor: agent,
						subject: agent,
						runId: crypto.randomUUID(),
						request: "bounds",
						trace: "",
					},
					identity: identityOf(frozenArgs()),
					projection: { operation: "resend-emails" },
					frozenArgs: { text: "ok" },
					ttlSeconds,
				}),
				"invalid_ttl",
			);
		}
		await rejects(
			approvals.enqueue({
				context: {
					org: "alpha",
					actor: agent,
					subject: agent,
					runId: crypto.randomUUID(),
					request: "bounds",
					trace: "",
				},
				identity: { ...identityOf(frozenArgs()), binding: "not-hex" },
				projection: { operation: "resend-emails" },
				frozenArgs: { text: "ok" },
				ttlSeconds: 60,
			}),
			"invalid_context",
		);
		await rejects(
			approvals.decide(good.id, "alpha", agent, "accept", "browser"),
			"human_required",
		);
	});
	await attempt("human-only-decision-foreign-org-agent-refused", async () => {
		const { id } = await enqueue();
		await rejects(
			approvals.decide(id, "beta", humanBeta, "accept", "browser"),
			"not_found",
		);
		await rejects(
			approvals.decide(id, "alpha", agent, "accept", "browser"),
			"human_required",
		);
		await rejects(
			approvals.decide(id, "alpha", "no-such-human", "decline", "browser"),
			"human_required",
		);
		await approvals.decide(id, "alpha", human, "accept", "browser");
		assert.equal((await row(id)).state, "approved");
		await rejects(
			approvals.decide(id, "alpha", human, "accept", "browser"),
			"already_decided",
		);
		await approvals.decide(id, "alpha", human, "cancel", "browser");
		assert.equal((await row(id)).state, "cancelled");
	});
	await attempt(
		"reg-n2-decision-attempt-and-success-events-are-distinct",
		async () => {
			for (const action of ["accept", "decline", "cancel"] as const) {
				const { id } = await enqueue();
				await approvals.decide(id, "alpha", human, action, "browser");
				const events =
					await owner`SELECT kind,payload FROM gw_audit WHERE payload->>'approval'=${id} AND kind LIKE 'tool.approval.%' ORDER BY seq`;
				assert.deepEqual(
					events.map((event) => event.kind),
					[
						"tool.approval.enqueue",
						"tool.approval.decision_attempt",
						`tool.approval.${action}`,
					],
				);
				assert.equal(events[1].payload.action, action);
				assert.equal(events[1].payload.decider, human);
				assert.equal(events[1].payload.deciderKind, "human");
				assert.equal(events[1].payload.channel, "browser");
				assert.equal(events[2].payload.decider, human);
				assert.equal(events[2].payload.deciderKind, "human");
				assert.equal(
					(await row(id)).state,
					action === "accept"
						? "approved"
						: action === "decline"
							? "declined"
							: "cancelled",
				);
			}
		},
	);
	await attempt(
		"reg-n2-success-audit-denial-rolls-back-attempt-and-decision",
		async () => {
			await owner.unsafe(
				`CREATE FUNCTION fixture_deny_decision_success() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind IN ('tool.approval.accept','tool.approval.decline','tool.approval.cancel') THEN RAISE EXCEPTION 'fixture decision success audit denied'; END IF; RETURN NEW; END $$`,
			);
			await owner.unsafe(
				"CREATE TRIGGER fixture_decision_success BEFORE INSERT ON gw_audit FOR EACH ROW EXECUTE FUNCTION fixture_deny_decision_success()",
			);
			try {
				for (const action of ["accept", "decline", "cancel"] as const) {
					const { id } = await enqueue();
					await rejects(
						approvals.decide(id, "alpha", human, action, "browser"),
						"audit_denied",
					);
					const stored = await row(id);
					assert.equal(stored.state, "pending");
					assert.equal(stored.decided_by, null);
					const events =
						await owner`SELECT kind FROM gw_audit WHERE payload->>'approval'=${id}`;
					assert.deepEqual(
						events.map((event) => event.kind),
						["tool.approval.enqueue"],
					);
				}
			} finally {
				await owner.unsafe("DROP TRIGGER fixture_decision_success ON gw_audit");
				await owner.unsafe("DROP FUNCTION fixture_deny_decision_success()");
			}
		},
	);
	await attempt("single-claim-single-release-idempotent-report", async () => {
		const { id, args, identity } = await enqueue();
		await approvals.decide(id, "alpha", human, "accept", "browser");
		const payload = await approvals.claim(
			id,
			"alpha",
			"worker-main",
			async () => true,
		);
		assert.deepEqual(payload.args, args);
		assert.equal(payload.identity.operation, identity.operation);
		assert.equal(payload.identity.binding, identity.binding);
		assert.equal(payload.context.org, "alpha");
		assert.equal(payload.context.runId, (await row(id)).run_id);
		await rejects(
			approvals.claim(id, "alpha", "worker-main", async () => true),
			"not_claimable",
		);
		await approvals.report(id, "alpha", "worker-main", "succeeded");
		await approvals.report(id, "alpha", "worker-main", "succeeded");
		await rejects(
			approvals.report(id, "alpha", "worker-main", "failed"),
			"not_reportable",
		);
		await rejects(
			approvals.claim(id, "alpha", "worker-main", async () => true),
			"not_claimable",
		);
		assert.equal((await row(id)).state, "succeeded");
	});
	await attempt(
		"serialized-concurrent-connection-claim-exactly-one-winner",
		async () => {
			const raceA = postgres(runtimeDsn, {
				max: 1,
				onnotice: () => {},
				connection: { application_name: "ta-race-a" },
			});
			const raceB = postgres(runtimeDsn, {
				max: 1,
				onnotice: () => {},
				connection: { application_name: "ta-race-b" },
			});
			// Council R2 F4 repair: unlock must be visible to the sibling
			// finally, otherwise every run throws ReferenceError there even
			// after a successful race.
			let unlock: (() => void) | undefined;
			try {
				const { id } = await enqueue();
				await approvals.decide(id, "alpha", human, "accept", "browser");
				const gate = new Promise<void>((resolve) => {
					unlock = resolve;
				});
				let locked!: () => void;
				const ready = new Promise<void>((resolve) => {
					locked = resolve;
				});
				const blocker = owner.begin(async (tx) => {
					await tx`SELECT pg_advisory_xact_lock(719324821)`;
					locked();
					await gate;
				});
				await ready;
				const tryClaim = (name: string) =>
					createToolApprovals(
						gatewayStore(name === "a" ? raceA : raceB),
						fixtureKey(),
						bounds,
					)
						.claim(id, "alpha", `worker-race-${name}`, async () => true)
						.then(
							(value) => ({ value }),
							(error) => ({ error }),
						);
				const first = tryClaim("a");
				await waiting("ta-race-a");
				const second = tryClaim("b");
				await waiting("ta-race-b");
				// Prove the gate release was armed before invoking; the sibling
				// finally still guards cleanup with optional chaining.
				assert.ok(unlock !== undefined, "race gate release initialized");
				unlock();
				await blocker;
				const [one, two] = await Promise.all([first, second]);
				const failures = [one, two].filter((r) => "error" in r);
				const winners = [one, two].filter((r) => "value" in r);
				assert.equal(winners.length, 1, "exactly one claim winner");
				assert.equal(failures.length, 1);
				assert.equal(
					(failures[0] as { error: { reason: string } }).error.reason,
					"not_claimable",
				);
				assert.equal((await row(id)).state, "dispatching");
				// Test hygiene: leave the row terminal so later recovery groups
				// never see it as a stale dispatch candidate.
				const winnerRow = await row(id);
				await approvals.report(
					id,
					"alpha",
					String(winnerRow.claimed_by),
					"failed",
				);
				assert.equal((await row(id)).state, "failed");
			} finally {
				unlock?.();
				await raceA.end();
				await raceB.end();
			}
		},
	);
	await attempt(
		"cross-process-claim-contention-one-winner-owner-only-report",
		async () => {
			const { id, args } = await enqueue();
			assert.ok(isFixtureArgs(args), "default fixture args carry text+marker");
			await approvals.decide(id, "alpha", human, "accept", "browser");
			const outputs = await spawnWorkers(4, id);
			const claimed = outputs.filter((o) => o.startsWith("CLAIMED"));
			const denied = outputs.filter((o) => o.startsWith("DENIED"));
			assert.equal(claimed.length, 1, JSON.stringify(outputs));
			assert.equal(denied.length, 3);
			const claimedOutput = claimed[0];
			if (typeof claimedOutput !== "string") throw new Error("no claim output");
			assert.ok(claimedOutput.includes(args.marker));
			assert.ok(denied.every((o) => o.endsWith("not_claimable")));
			assert.equal((await row(id)).state, "dispatching");
			// Council R2 F4 repair: exercise the claim-owner gate while the row
			// is still dispatching. The old order reported a terminal outcome
			// first, so the wrong-worker report hit not_reportable before the
			// owner check and claim_owner was never proven.
			const winner = `worker-${outputs.indexOf(claimed[0])}`;
			await rejects(
				approvals.report(id, "alpha", "worker-other", "succeeded"),
				"claim_owner",
			);
			await approvals.report(id, "alpha", winner, "failed");
			assert.equal((await row(id)).state, "failed");
		},
	);
	// Council R2 F1 regression (fixed in production; stays as a regression):
	// decide/claim refusal of an expired row must persist the expired
	// transition AND exactly one tool.approval.expired audit. Current source
	// throws inside sql.begin, rolling both writes back.
	await attempt("lease-expiry-blocks-decision-and-claim", async () => {
		const decideExpiry = await enqueue({ ttlSeconds: 1 });
		await new Promise((r) => setTimeout(r, 1300));
		await rejects(
			approvals.decide(decideExpiry.id, "alpha", human, "accept", "browser"),
			"expired",
		);
		assert.equal(
			(await row(decideExpiry.id)).state,
			"expired",
			"F1: decide refusal must persist the expired transition",
		);
		const [decideEvents] =
			await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind='tool.approval.expired' AND payload->>'approval'=${decideExpiry.id}`;
		assert.equal(
			decideEvents.n,
			1,
			"F1: decide refusal must persist exactly one expiry audit",
		);
		const claimExpiry = await enqueue({ ttlSeconds: 1 });
		await approvals.decide(claimExpiry.id, "alpha", human, "accept", "browser");
		await new Promise((r) => setTimeout(r, 1300));
		await rejects(
			approvals.claim(claimExpiry.id, "alpha", "worker-x", async () => true),
			"expired",
		);
		assert.equal(
			(await row(claimExpiry.id)).state,
			"expired",
			"F1: claim refusal must persist the expired transition",
		);
		const [claimEvents] =
			await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind='tool.approval.expired' AND payload->>'approval'=${claimExpiry.id}`;
		assert.equal(
			claimEvents.n,
			1,
			"F1: claim refusal must persist exactly one expiry audit",
		);
		await rejects(
			approvals.claim(claimExpiry.id, "alpha", "worker-x", async () => true),
			"not_claimable",
		);
	});
	await attempt("decline-and-cancel-block-claim", async () => {
		const declined = await enqueue();
		await approvals.decide(declined.id, "alpha", human, "decline", "browser");
		await rejects(
			approvals.claim(declined.id, "alpha", "worker-x", async () => true),
			"not_claimable",
		);
		const cancelled = await enqueue();
		await approvals.decide(cancelled.id, "alpha", human, "cancel", "browser");
		await rejects(
			approvals.claim(cancelled.id, "alpha", "worker-x", async () => true),
			"not_claimable",
		);
		assert.equal((await row(declined.id)).state, "declined");
		assert.equal((await row(cancelled.id)).state, "cancelled");
	});
	await attempt(
		"tampered-envelope-binding-wrong-key-fail-closed-no-release",
		async () => {
			const tamperedJson = await enqueue();
			await approvals.decide(
				tamperedJson.id,
				"alpha",
				human,
				"accept",
				"browser",
			);
			await owner`UPDATE gw_tool_approval SET envelope='{"v":1,"alg":"aes-256-gcm","iv":"AAAA","tag":"AAAA","ct":"AAAA"}' WHERE id=${tamperedJson.id}`;
			await rejects(
				approvals.claim(tamperedJson.id, "alpha", "worker-x", async () => true),
				"integrity_failure",
			);
			const tamperedByte = await enqueue();
			await approvals.decide(
				tamperedByte.id,
				"alpha",
				human,
				"accept",
				"browser",
			);
			await owner`UPDATE gw_tool_approval SET envelope=replace(envelope,'"ct":"','"ct":"X') WHERE id=${tamperedByte.id}`;
			await rejects(
				approvals.claim(tamperedByte.id, "alpha", "worker-x", async () => true),
				"integrity_failure",
			);
			const tamperedBinding = await enqueue();
			await approvals.decide(
				tamperedBinding.id,
				"alpha",
				human,
				"accept",
				"browser",
			);
			await owner`UPDATE gw_tool_approval SET binding=${"0".repeat(64)} WHERE id=${tamperedBinding.id}`;
			await rejects(
				approvals.claim(
					tamperedBinding.id,
					"alpha",
					"worker-x",
					async () => true,
				),
				"integrity_failure",
			);
			const wrongKey = createToolApprovals(
				store,
				createHash("sha256").update("different-fixture-key").digest(),
				bounds,
			);
			const wrongKeyRow = await enqueue();
			await approvals.decide(
				wrongKeyRow.id,
				"alpha",
				human,
				"accept",
				"browser",
			);
			await rejects(
				wrongKey.claim(wrongKeyRow.id, "alpha", "worker-x", async () => true),
				"integrity_failure",
			);
			for (const id of [
				tamperedJson.id,
				tamperedByte.id,
				tamperedBinding.id,
				wrongKeyRow.id,
			])
				assert.equal(
					(await row(id)).state,
					"approved",
					`${id} must stay approved`,
				);
		},
	);
	// Council R2 F4 label narrowing: this exercises the recheck SEAM (runs in
	// the claim transaction, fail closed, row stays approved) with a
	// subject-permission probe only. It does NOT prove credential, delegation,
	// run-binding or operation-policy revalidation — the production recheck
	// remains an integration obligation.
	await attempt(
		"recheck-false-fails-closed-revoked-subject-blocks-release",
		async () => {
			const { id } = await enqueue();
			await approvals.decide(id, "alpha", human, "accept", "browser");
			const currentRights = async (
				tx: Parameters<
					Parameters<ReturnType<typeof createToolApprovals>["claim"]>[3]
				>[0],
				record: { subject: string },
			) => {
				const [p] =
					await tx`SELECT permissions FROM gw_principal WHERE id=${record.subject} AND enabled=true`;
				return !!p && (p.permissions as string[]).includes("mcp:status");
			};
			await owner`UPDATE gw_principal SET enabled=false WHERE id=${agent}`;
			try {
				await rejects(
					approvals.claim(id, "alpha", "worker-x", currentRights),
					"claim_denied",
				);
				assert.equal((await row(id)).state, "approved");
			} finally {
				await owner`UPDATE gw_principal SET enabled=true WHERE id=${agent}`;
			}
			const payload = await approvals.claim(
				id,
				"alpha",
				"worker-x",
				currentRights,
			);
			assert.ok(payload.args);
			await approvals.report(id, "alpha", "worker-x", "succeeded");
		},
	);
	// Council R2 F1 regression (fixed in production; stays as a regression): the
	// claim_denied audit must persist after a refused recheck while the row
	// stays approved. Current source appends the audit and then throws inside
	// sql.begin, rolling the audit back.
	await attempt(
		"reg-f1-claim-denied-audit-persists-row-stays-approved",
		async () => {
			const { id } = await enqueue();
			await approvals.decide(id, "alpha", human, "accept", "browser");
			await rejects(
				approvals.claim(id, "alpha", "worker-cd", async () => false),
				"claim_denied",
			);
			assert.equal((await row(id)).state, "approved");
			const [event] =
				await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind='tool.approval.claim_denied' AND payload->>'approval'=${id}`;
			assert.equal(
				event.n,
				1,
				"F1: claim_denied audit must persist after the refused recheck",
			);
		},
	);
	// Council R2 F4 coverage completion: audit-insert denial must roll back
	// report and BOTH recovery loops (expiry + stale-dispatch classification),
	// not only enqueue/decide/claim.
	await attempt(
		"audit-denial-rolls-back-enqueue-decide-claim-report-recover",
		async () => {
			const before = await enqueue();
			await owner`REVOKE INSERT ON gw_audit FROM gateway_runtime`;
			try {
				const context = {
					org: "alpha",
					actor: agent,
					subject: agent,
					runId: crypto.randomUUID(),
					request: "audit-fail-enqueue",
					trace: "",
				};
				await rejects(
					approvals.enqueue({
						context,
						identity: identityOf(frozenArgs()),
						projection: { operation: "resend-emails" },
						frozenArgs: { text: "ok" },
						ttlSeconds: 60,
					}),
					"audit_denied",
				);
				assert.equal(
					(
						await owner`SELECT count(*)::int AS n FROM gw_tool_approval WHERE run_id=${context.runId}`
					)[0].n,
					0,
					"failed enqueue must not persist a row",
				);
				await rejects(
					approvals.decide(before.id, "alpha", human, "accept", "browser"),
					"audit_denied",
				);
				assert.equal((await row(before.id)).state, "pending");
			} finally {
				await owner`GRANT INSERT ON gw_audit TO gateway_runtime`;
			}
			const decided = await enqueue();
			await approvals.decide(decided.id, "alpha", human, "accept", "browser");
			await owner`REVOKE INSERT ON gw_audit FROM gateway_runtime`;
			try {
				await rejects(
					approvals.claim(decided.id, "alpha", "worker-x", async () => true),
					"audit_denied",
				);
				assert.equal((await row(decided.id)).state, "approved");
			} finally {
				await owner`GRANT INSERT ON gw_audit TO gateway_runtime`;
			}
			// report rollback
			const reporting = await enqueue();
			await approvals.decide(reporting.id, "alpha", human, "accept", "browser");
			await approvals.claim(
				reporting.id,
				"alpha",
				"worker-ar",
				async () => true,
			);
			await owner`REVOKE INSERT ON gw_audit FROM gateway_runtime`;
			try {
				await rejects(
					approvals.report(reporting.id, "alpha", "worker-ar", "succeeded"),
					"audit_denied",
				);
				assert.equal(
					(await row(reporting.id)).state,
					"dispatching",
					"report must not persist without its audit",
				);
			} finally {
				await owner`GRANT INSERT ON gw_audit TO gateway_runtime`;
			}
			await approvals.report(reporting.id, "alpha", "worker-ar", "succeeded");
			// recover (expiry loop) rollback. Remove other expired candidates
			// first so the denial provably originates from this group's row.
			await owner`DELETE FROM gw_tool_approval WHERE state IN ('pending','approved') AND expires_at<=clock_timestamp()`;
			const expiring = await enqueue({ ttlSeconds: 1 });
			await new Promise((r) => setTimeout(r, 1300));
			await owner`REVOKE INSERT ON gw_audit FROM gateway_runtime`;
			try {
				await rejects(approvals.recover(), "audit_denied");
				assert.equal(
					(await row(expiring.id)).state,
					"pending",
					"recovery must not expire a row without its audit",
				);
				const [expiredEvent] =
					await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind='tool.approval.expired' AND payload->>'approval'=${expiring.id}`;
				assert.equal(expiredEvent.n, 0);
			} finally {
				await owner`GRANT INSERT ON gw_audit TO gateway_runtime`;
			}
			// recover (stale-dispatch loop) rollback
			await owner`DELETE FROM gw_tool_approval WHERE state IN ('pending','approved') AND expires_at<=clock_timestamp()`;
			const staleAr = await enqueue();
			await approvals.decide(staleAr.id, "alpha", human, "accept", "browser");
			await tightApprovals.claim(
				staleAr.id,
				"alpha",
				"worker-ars",
				async () => true,
			);
			await new Promise((r) => setTimeout(r, 1300));
			await owner`REVOKE INSERT ON gw_audit FROM gateway_runtime`;
			try {
				await rejects(tightApprovals.recover(), "audit_denied");
				assert.equal(
					(await row(staleAr.id)).state,
					"dispatching",
					"recovery must not classify a row without its audit",
				);
				const [unknownEvent] =
					await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind='tool.approval.outcome_unknown' AND payload->>'approval'=${staleAr.id}`;
				assert.equal(unknownEvent.n, 0);
			} finally {
				await owner`GRANT INSERT ON gw_audit TO gateway_runtime`;
			}
			await approvals.report(staleAr.id, "alpha", "worker-ars", "failed");
		},
	);
	await attempt(
		"crash-recovery-classifies-unknown-never-redispatches",
		async () => {
			const { id } = await enqueue();
			await approvals.decide(id, "alpha", human, "accept", "browser");
			const holder = await holdWorker(id);
			assert.match(holder.text, /^CLAIMED /);
			assert.equal((await row(id)).state, "dispatching");
			holder.child.kill("SIGKILL");
			await holder.child.exited;
			await approvals.recover();
			assert.equal(
				(await row(id)).state,
				"dispatching",
				"fresh claim must not be classified",
			);
			await new Promise((r) => setTimeout(r, 3300));
			await approvals.recover();
			assert.equal((await row(id)).state, "outcome_unknown");
			const [unknown] =
				await owner`SELECT payload FROM gw_audit WHERE kind='tool.approval.outcome_unknown' AND payload->>'approval'=${id}`;
			assert.equal(unknown.payload.externalEffect, "unknown");
			await rejects(
				approvals.claim(id, "alpha", "worker-y", async () => true),
				"not_claimable",
			);
			await rejects(
				approvals.report(id, "alpha", "worker-0", "succeeded"),
				"not_reportable",
			);
			await approvals.recover();
			const events =
				await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind='tool.approval.outcome_unknown' AND payload->>'approval'=${id}`;
			assert.equal(events[0].n, 1);
		},
	);
	// Council R2 F2 regression (fixed in production; stays as a regression):
	// recovery selects candidates outside the advisory-locked transaction, so
	// a report committing in that window is audited outcome_unknown even
	// though its conditional UPDATE transitions zero rows. Deterministic via
	// advisory-lock queue order: holder -> report tx -> recovery tx (PostgreSQL
	// grants same-lock exclusive waiters FIFO), observed through pg_locks
	// before the holder releases. All barriers release in finally.
	await attempt(
		"reg-f2-reported-row-never-gains-contradictory-unknown-audit",
		async () => {
			const { id } = await enqueue();
			await approvals.decide(id, "alpha", human, "accept", "browser");
			await tightApprovals.claim(id, "alpha", "worker-f2a", async () => true);
			await new Promise((r) => setTimeout(r, 1300));
			// Earlier groups' expired rows must not be recovery candidates:
			// their per-row transactions would consume the barrier window and
			// defer this row's candidate selection past the release.
			await owner`DELETE FROM gw_tool_approval WHERE state IN ('pending','approved') AND expires_at<=clock_timestamp()`;
			const rpt = postgres(runtimeDsn, {
				max: 1,
				onnotice: () => {},
				connection: { application_name: "ta-f2a-rpt" },
			});
			const rec = postgres(runtimeDsn, {
				max: 1,
				onnotice: () => {},
				connection: { application_name: "ta-f2a-rec" },
			});
			let release: (() => void) | undefined;
			try {
				const gate = new Promise<void>((resolve) => {
					release = resolve;
				});
				let holderReady!: () => void;
				const held = new Promise<void>((resolve) => {
					holderReady = resolve;
				});
				const holder = owner.begin(async (tx) => {
					await tx`SELECT pg_advisory_xact_lock(719324821)`;
					holderReady();
					await gate;
				});
				await held;
				const reportDone = createToolApprovals(
					gatewayStore(rpt),
					fixtureKey(),
					bounds,
				)
					.report(id, "alpha", "worker-f2a", "succeeded")
					.then(
						(value) => ({ value }),
						(error) => ({ error }),
					);
				await waiting("ta-f2a-rpt");
				const recoverDone = createToolApprovals(
					gatewayStore(rec),
					fixtureKey(),
					tightLease,
				)
					.recover()
					.then(
						(value) => ({ value }),
						(error) => ({ error }),
					);
				await waiting("ta-f2a-rec");
				// Prove the barrier release was armed before invoking; the
				// sibling finally still guards cleanup with optional chaining.
				assert.ok(release !== undefined, "F2a barrier release initialized");
				release();
				await holder;
				const [reported, recovered] = await Promise.all([
					reportDone,
					recoverDone,
				]);
				assert.ok(
					!("error" in reported),
					`report must win the queue: ${JSON.stringify(reported)}`,
				);
				assert.ok(
					!("error" in recovered),
					`recover must resolve: ${JSON.stringify(recovered)}`,
				);
				assert.equal((await row(id)).state, "succeeded");
				const [unknown] =
					await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind='tool.approval.outcome_unknown' AND payload->>'approval'=${id}`;
				assert.equal(
					unknown.n,
					0,
					"F2: a reported row must never gain an outcome_unknown audit",
				);
			} finally {
				release?.();
				await rpt.end();
				await rec.end();
			}
		},
	);
	// Council R2 F2 regression (fixed in production; stays as a regression): two
	// concurrent recoveries over the same stale candidate must record exactly
	// one outcome_unknown event. Current source appends the audit before the
	// conditional UPDATE in both, duplicating the event.
	await attempt(
		"reg-f2-concurrent-recovery-records-single-unknown-event",
		async () => {
			const { id } = await enqueue();
			await approvals.decide(id, "alpha", human, "accept", "browser");
			await tightApprovals.claim(id, "alpha", "worker-f2b", async () => true);
			await new Promise((r) => setTimeout(r, 1300));
			await owner`DELETE FROM gw_tool_approval WHERE state IN ('pending','approved') AND expires_at<=clock_timestamp()`;
			const recA = postgres(runtimeDsn, {
				max: 1,
				onnotice: () => {},
				connection: { application_name: "ta-f2b-a" },
			});
			const recB = postgres(runtimeDsn, {
				max: 1,
				onnotice: () => {},
				connection: { application_name: "ta-f2b-b" },
			});
			let release: (() => void) | undefined;
			try {
				const gate = new Promise<void>((resolve) => {
					release = resolve;
				});
				let holderReady!: () => void;
				const held = new Promise<void>((resolve) => {
					holderReady = resolve;
				});
				const holder = owner.begin(async (tx) => {
					await tx`SELECT pg_advisory_xact_lock(719324821)`;
					holderReady();
					await gate;
				});
				await held;
				const recoveryA = createToolApprovals(
					gatewayStore(recA),
					fixtureKey(),
					tightLease,
				)
					.recover()
					.then(
						(value) => ({ value }),
						(error) => ({ error }),
					);
				await waiting("ta-f2b-a");
				const recoveryB = createToolApprovals(
					gatewayStore(recB),
					fixtureKey(),
					tightLease,
				)
					.recover()
					.then(
						(value) => ({ value }),
						(error) => ({ error }),
					);
				await waiting("ta-f2b-b");
				// Prove the barrier release was armed before invoking; the
				// sibling finally still guards cleanup with optional chaining.
				assert.ok(release !== undefined, "F2b barrier release initialized");
				release();
				await holder;
				const [a, b] = await Promise.all([recoveryA, recoveryB]);
				assert.ok(
					!("error" in a),
					`recovery A must resolve: ${JSON.stringify(a)}`,
				);
				assert.ok(
					!("error" in b),
					`recovery B must resolve: ${JSON.stringify(b)}`,
				);
				assert.equal((await row(id)).state, "outcome_unknown");
				const [events] =
					await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind='tool.approval.outcome_unknown' AND payload->>'approval'=${id}`;
				assert.equal(
					events.n,
					1,
					"F2: concurrent recoveries must not duplicate the unknown event",
				);
			} finally {
				release?.();
				await recA.end();
				await recB.end();
			}
		},
	);
	// Council R2 F3 regression (fixed in production; stays as a regression): the
	// same-outcome no-op runs before the claimed_by check, so a different
	// worker silently acks another worker's terminal result. Same-owner replay
	// must stay an idempotent no-op.
	await attempt("reg-f3-terminal-replay-requires-claim-owner", async () => {
		const { id } = await enqueue();
		await approvals.decide(id, "alpha", human, "accept", "browser");
		await approvals.claim(id, "alpha", "worker-f3", async () => true);
		await approvals.report(id, "alpha", "worker-f3", "succeeded");
		await approvals.report(id, "alpha", "worker-f3", "succeeded");
		await rejects(
			approvals.report(id, "alpha", "worker-other", "succeeded"),
			"claim_owner",
		);
		assert.equal((await row(id)).state, "succeeded");
	});
	await attempt("reg-f3-unknown-replay-requires-claim-owner", async () => {
		const { id } = await enqueue();
		await approvals.decide(id, "alpha", human, "accept", "browser");
		await tightApprovals.claim(id, "alpha", "worker-f3u", async () => true);
		await new Promise((r) => setTimeout(r, 1300));
		await tightApprovals.recover();
		assert.equal((await row(id)).state, "outcome_unknown");
		await tightApprovals.report(id, "alpha", "worker-f3u", "outcome_unknown");
		await rejects(
			tightApprovals.report(id, "alpha", "worker-other", "outcome_unknown"),
			"claim_owner",
		);
	});
	// Council R8 N1 regression (fixed in production; stays as a regression): claim's
	// winning UPDATE lacks a DB-time expiry guard, so a recheck held past the
	// deadline can still commit dispatching and release the payload. The recheck
	// below releases ONLY once the database observes its own clock past
	// expires_at, then returns true — the authority callback is legitimate.
	await attempt(
		"reg-n1-held-recheck-crossing-expiry-refuses-and-releases-nothing",
		async () => {
			const { id } = await enqueue({ ttlSeconds: 2 });
			await approvals.decide(id, "alpha", human, "accept", "browser");
			await rejects(
				approvals.claim(id, "alpha", "worker-n1", async (tx) => {
					await dbPastExpiry(tx, id);
					return true;
				}),
				"expired",
			);
			assert.equal(
				(await row(id)).state,
				"expired",
				"N1: refused claim must leave the row durably expired",
			);
			const [expiryEvents] =
				await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind='tool.approval.expired' AND payload->>'approval'=${id}`;
			assert.equal(expiryEvents.n, 1, "N1: exactly one expiry event");
			const [claimEvents] =
				await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind='tool.approval.claim' AND payload->>'approval'=${id}`;
			assert.equal(
				claimEvents.n,
				0,
				"N1: zero claim events — no payload release",
			);
		},
	);
	// Council R8 N1 coverage completion (expected GREEN on fixed bytes too): the
	// committed-refusal expiry path must keep genuine audit-failure rollback —
	// an audit insert denied while the recheck crosses the deadline rolls the
	// expiry transition back and releases nothing. Grant restored in finally.
	await attempt(
		"reg-n1-expiry-crossing-audit-denial-rolls-back-nothing-released",
		async () => {
			const { id } = await enqueue({ ttlSeconds: 2 });
			await approvals.decide(id, "alpha", human, "accept", "browser");
			await owner`REVOKE INSERT ON gw_audit FROM gateway_runtime`;
			try {
				await rejects(
					approvals.claim(id, "alpha", "worker-n1b", async (tx) => {
						await dbPastExpiry(tx, id);
						return true;
					}),
					"audit_denied",
				);
				assert.equal(
					(await row(id)).state,
					"approved",
					"N1: audit denial must roll the expiry transition back",
				);
				const [events] =
					await owner`SELECT count(*)::int AS n FROM gw_audit WHERE payload->>'approval'=${id} AND kind IN ('tool.approval.expired','tool.approval.claim')`;
				assert.equal(
					events.n,
					0,
					"N1: no expiry or claim event without its audit",
				);
			} finally {
				await owner`GRANT INSERT ON gw_audit TO gateway_runtime`;
			}
		},
	);
	// Council R8 N1 regression (fixed in production; stays as a regression): decide's
	// acceptance UPDATE runs after an awaited audit append with no DB-time
	// guard, so a decision whose audit wait crosses the deadline is still
	// accepted. The wrapped store's audit gate releases ONLY once the database
	// observes expiry (owner-side poll — the decide tx holds the global advisory
	// lock, so the watch must not take it). Fixed shape: the attempted-action
	// audit may stand as the record of the attempt, but the guarded acceptance
	// UPDATE must miss, persist the F1 expired transition, and refuse.
	await attempt(
		"reg-n1-decide-audit-wait-window-never-accepts-after-deadline",
		async () => {
			const { id } = await enqueue({ ttlSeconds: 2 });
			let release: (() => void) | undefined;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			let dbObserved = false;
			let auditEntered = false;
			const watch = (async () => {
				for (let n = 0; n < 500; n++) {
					const [obs] =
						await owner`SELECT (clock_timestamp() > expires_at) AS past FROM gw_tool_approval WHERE id=${id}`;
					if (obs && obs.past === true) {
						dbObserved = true;
						break;
					}
					await new Promise((resolve) => setTimeout(resolve, 20));
				}
				release?.();
			})();
			const slowAuditStore: GatewayStore = {
				...store,
				audit: async (
					...args: Parameters<GatewayStore["audit"]>
				): Promise<void> => {
					auditEntered = true;
					await gate;
					return store.audit(...args);
				},
			};
			const slowAuditApprovals = createToolApprovals(
				slowAuditStore,
				fixtureKey(),
				bounds,
			);
			try {
				await rejects(
					slowAuditApprovals.decide(id, "alpha", human, "accept", "browser"),
					"expired",
				);
				assert.ok(auditEntered, "decision entered the held audit path");
				assert.ok(dbObserved, "audit gate released only on DB-observed expiry");
				const attempts =
					await owner`SELECT payload FROM gw_audit WHERE kind='tool.approval.decision_attempt' AND payload->>'approval'=${id}`;
				assert.equal(attempts.length, 1);
				assert.equal(attempts[0].payload.action, "accept");
				assert.equal(attempts[0].payload.decider, human);
				assert.equal(attempts[0].payload.deciderKind, "human");
				assert.equal(
					(await row(id)).state,
					"expired",
					"N1: post-deadline decision must leave the row expired",
				);
				const [acceptEvents] =
					await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind='tool.approval.accept' AND payload->>'approval'=${id}`;
				assert.equal(
					acceptEvents.n,
					0,
					"N2: an expired attempt is not a successful acceptance",
				);
				const [expiryEvents] =
					await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind='tool.approval.expired' AND payload->>'approval'=${id}`;
				assert.equal(
					expiryEvents.n,
					1,
					"N1: exactly one expiry event after the wait window",
				);
			} finally {
				release?.();
				await watch;
			}
		},
	);
	// Council R8 N1 regression (fixed in production; stays as a regression): the lazy
	// expiry prechecks consult the application clock, so a skewed app clock
	// expires a row the database has not expired. The winning DB-time predicate
	// is the authority; this group pins the lazy prechecks to it.
	await attempt(
		"reg-n1-skewed-app-clock-cannot-preexpire-live-row",
		async () => {
			const { id } = await enqueue({ ttlSeconds: 120 });
			await approvals.decide(id, "alpha", human, "accept", "browser");
			const stored = await row(id);
			const realNow = Date.now;
			try {
				Date.now = () => new Date(stored.expires_at).getTime() + 5000;
				const outcome = await approvals
					.claim(id, "alpha", "worker-n1s", async () => true)
					.then(
						(value) => ({ value }),
						(error) => ({ error }),
					);
				assert.ok(
					!("error" in outcome),
					`N1: app clock must not expire a DB-live row: ${JSON.stringify(outcome)}`,
				);
				assert.equal((await row(id)).state, "dispatching");
				await approvals.report(id, "alpha", "worker-n1s", "failed");
			} finally {
				Date.now = realNow;
			}
		},
	);
	// (created_at,id) keyset: bounded tenant-scoped projection here; tied
	// timestamps are proved in `keyset-queue-pages-do-not-skip-tied-timestamps`.
	await attempt(
		"bounded-queue-detail-projections-tenant-isolated",
		async () => {
			for (let n = 0; n < 3; n++) await enqueue();
			const page = await approvals.queue("alpha", { limit: 2 });
			assert.equal(page.rows.length, 2);
			assert.ok(page.next);
			const next = await approvals.queue("alpha", {
				limit: 2,
				before: page.next,
			});
			assert.ok(next.rows.length >= 1);
			assert.ok(
				page.rows.every((r) => ["pending", "approved"].includes(r.state)),
			);
			assert.ok(page.rows.every((r) => !("envelope" in r)));
			const empty = await approvals.queue("beta", { limit: 10 });
			assert.equal(empty.rows.length, 0);
			const target = page.rows[0];
			if (!target) throw new Error("empty page");
			const full = await approvals.detail("alpha", target.id);
			assert.equal(full.state, target.state);
			assert.ok(!("envelope" in full));
			await rejects(approvals.detail("beta", target.id), "not_found");
			await rejects(approvals.queue("alpha", { limit: 0 }), "invalid_page");
			await rejects(approvals.queue("alpha", { limit: 51 }), "invalid_page");
		},
	);
	await attempt("bounded-pending-queue-capacity", async () => {
		const first = await enqueue({ bounds: smallBounds, org: "beta" });
		await enqueue({ bounds: smallBounds, org: "beta" });
		await rejects(
			enqueue({ bounds: smallBounds, org: "beta" }),
			"approval_capacity",
		);
		assert.equal((await row(first.id)).state, "pending");
	});
	await attempt("no-args-or-secrets-in-audit-or-projection", async () => {
		const dump = JSON.stringify(
			await owner`SELECT kind,actor,subject,payload FROM gw_audit WHERE org='alpha'`,
		);
		assert.ok(!dump.includes("fixture-frozen-args-never-leak"));
		assert.ok(!dump.includes("MARK-"));
		const rows = JSON.stringify(
			await owner`SELECT projection,state FROM gw_tool_approval WHERE org='alpha'`,
		);
		assert.ok(!rows.includes("fixture-frozen-args-never-leak"));
	});
	// --- S2b: decision authority, keyset paging, dispatch-run lifecycle -------
	// Earlier groups leave enqueue runs open; the 64-run ceiling is not under test.
	await owner`UPDATE gw_run SET outcome='completed', terminal_choice=NULL WHERE outcome='running'`;
	const acceptAgent = await store.createAgent(human, [
		"mcp:status",
		"approvals:accept",
	]);
	const otherAgent = await store.createAgent(human, [
		"mcp:status",
		"approvals:accept",
	]);
	const plainAgent = await store.createAgent(human, ["mcp:status"]);
	await owner`INSERT INTO gw_principal(id,kind,org,subject,permissions,origin) VALUES ('issuer-human','human','alpha','issuer-human-sub',${JSON.stringify(["manage", "mcp:status", "approvals:accept"])}::text::jsonb,'stellarc-auth')`;
	// An approval whose actor and subject are `who`, as `store.authorize` would
	// have recorded them for that caller.
	const enqueueFor = async (who: string) => {
		const made = await enqueue();
		await owner`UPDATE gw_tool_approval SET actor=${who}, subject=${who} WHERE id=${made.id}`;
		return made;
	};
	const decisionAudits = async (id: string) =>
		(
			await owner`SELECT count(*)::int AS n FROM gw_audit WHERE payload->>'approval'=${id} AND kind LIKE 'tool.approval.%' AND kind <> 'tool.approval.enqueue'`
		)[0].n as number;
	const untouched = async (id: string, state = "pending") => {
		assert.equal((await row(id)).state, state);
		assert.equal(
			await decisionAudits(id),
			0,
			"a refused decision writes no audit",
		);
	};

	await attempt(
		"s2b-browser-authority-is-a-local-human-and-one-answer",
		async () => {
			const made = await enqueue();
			const unknown = "00000000-0000-4000-8000-000000000000";
			for (const who of [
				"issuer-human",
				agent,
				acceptAgent,
				"no-such-principal",
			]) {
				// One answer for a caller without browser authority, whatever the id.
				await rejects(
					approvals.decide(made.id, "alpha", who, "accept", "browser"),
					"human_required",
				);
				await rejects(
					approvals.decide(unknown, "alpha", who, "accept", "browser"),
					"human_required",
				);
			}
			await untouched(made.id);
			await rejects(
				approvals.decide(made.id, "alpha", human, "accept", "nope" as never),
				"invalid_action",
			);
			await approvals.decide(made.id, "alpha", human, "accept", "browser");
			const events =
				await owner`SELECT payload FROM gw_audit WHERE kind='tool.approval.accept' AND payload->>'approval'=${made.id}`;
			assert.equal(events[0].payload.decider, human);
			assert.equal(events[0].payload.deciderKind, "human");
			assert.equal(events[0].payload.channel, "browser");
		},
	);

	await attempt("s2b-machine-cancel-only-own-pending-undelegated", async () => {
		const mine = await enqueueFor(acceptAgent);
		// Another agent, even one holding approvals:accept, gets the unknown-id answer.
		await rejects(
			approvals.decide(mine.id, "alpha", otherAgent, "cancel", "machine"),
			"not_found",
		);
		await rejects(
			approvals.decide(mine.id, "alpha", plainAgent, "cancel", "machine"),
			"not_found",
		);
		// A human is not the approval's actor.
		await rejects(
			approvals.decide(mine.id, "alpha", human, "cancel", "machine"),
			"not_found",
		);
		// Machine decline is never allowed.
		await rejects(
			approvals.decide(mine.id, "alpha", acceptAgent, "decline", "machine"),
			"forbidden",
		);
		await untouched(mine.id);
		// A delegated approval cannot be withdrawn by the machine route.
		const delegated = await enqueueFor(acceptAgent);
		await owner`UPDATE gw_tool_approval SET delegation='some-delegation' WHERE id=${delegated.id}`;
		await rejects(
			approvals.decide(delegated.id, "alpha", acceptAgent, "cancel", "machine"),
			"not_found",
		);
		await untouched(delegated.id);
		// Own means actor AND subject: either one alone naming the decider
		// is not enough (each guard must hold by itself).
		for (const [actor, subject] of [
			[otherAgent, acceptAgent],
			[acceptAgent, otherAgent],
		]) {
			const split = await enqueueFor(acceptAgent);
			await owner`UPDATE gw_tool_approval SET actor=${actor}, subject=${subject} WHERE id=${split.id}`;
			await rejects(
				approvals.decide(split.id, "alpha", acceptAgent, "cancel", "machine"),
				"not_found",
			);
			await untouched(split.id);
		}
		await approvals.decide(mine.id, "alpha", acceptAgent, "cancel", "machine");
		assert.equal((await row(mine.id)).state, "cancelled");
		const [done] =
			await owner`SELECT payload FROM gw_audit WHERE kind='tool.approval.cancel' AND payload->>'approval'=${mine.id}`;
		assert.equal(done.payload.deciderKind, "agent");
		assert.equal(done.payload.channel, "machine");
		// Approved-but-unclaimed is a browser withdrawal, never a machine one.
		const approved = await enqueueFor(acceptAgent);
		await approvals.decide(approved.id, "alpha", human, "accept", "browser");
		await rejects(
			approvals.decide(approved.id, "alpha", acceptAgent, "cancel", "machine"),
			"already_decided",
		);
		assert.equal((await row(approved.id)).state, "approved");
	});

	await attempt("s2b-machine-accept-needs-every-predicate", async () => {
		// No grant: the agent may not approve even its own request.
		const noGrant = await enqueueFor(plainAgent);
		await rejects(
			approvals.decide(noGrant.id, "alpha", plainAgent, "accept", "machine"),
			"forbidden",
		);
		await untouched(noGrant.id);
		// Grant, but not its own approval.
		const notMine = await enqueueFor(otherAgent);
		await rejects(
			approvals.decide(notMine.id, "alpha", acceptAgent, "accept", "machine"),
			"not_found",
		);
		await untouched(notMine.id);
		// A human, even a local one holding the string, is not an agent.
		const humanOwned = await enqueueFor(human);
		await owner`UPDATE gw_principal SET permissions=permissions||'["approvals:accept"]'::jsonb WHERE id=${human}`;
		await rejects(
			approvals.decide(humanOwned.id, "alpha", human, "accept", "machine"),
			"forbidden",
		);
		await owner`UPDATE gw_principal SET permissions=permissions-'approvals:accept' WHERE id=${human}`;
		// An issuer-synced principal holding the string cannot be the approver.
		const issuerOwned = await enqueueFor("issuer-human");
		await rejects(
			approvals.decide(
				issuerOwned.id,
				"alpha",
				"issuer-human",
				"accept",
				"machine",
			),
			"forbidden",
		);
		await rejects(
			approvals.decide(
				issuerOwned.id,
				"alpha",
				"issuer-human",
				"accept",
				"browser",
			),
			"human_required",
		);
		await untouched(issuerOwned.id);
		// A delegated approval is out of reach of the opt-in.
		const delegated = await enqueueFor(acceptAgent);
		await owner`UPDATE gw_tool_approval SET delegation='some-delegation' WHERE id=${delegated.id}`;
		await rejects(
			approvals.decide(delegated.id, "alpha", acceptAgent, "accept", "machine"),
			"not_found",
		);
		await untouched(delegated.id);
		// Every predicate holds: the agent approves its own pending request.
		const ok = await enqueueFor(acceptAgent);
		await approvals.decide(ok.id, "alpha", acceptAgent, "accept", "machine");
		assert.equal((await row(ok.id)).state, "approved");
		const events =
			await owner`SELECT kind,payload FROM gw_audit WHERE payload->>'approval'=${ok.id} AND kind IN ('tool.approval.decision_attempt','tool.approval.accept') ORDER BY seq`;
		assert.equal(events.length, 2);
		for (const event of events) {
			assert.equal(event.payload.decider, acceptAgent);
			assert.equal(event.payload.deciderKind, "agent");
			assert.equal(event.payload.channel, "machine");
		}
		// Withdrawing the grant ends the authority at once.
		const revoked = await enqueueFor(acceptAgent);
		await owner`UPDATE gw_principal SET permissions='["mcp:status"]'::jsonb WHERE id=${acceptAgent}`;
		try {
			await rejects(
				approvals.decide(revoked.id, "alpha", acceptAgent, "accept", "machine"),
				"forbidden",
			);
		} finally {
			await owner`UPDATE gw_principal SET permissions='["mcp:status","approvals:accept"]'::jsonb WHERE id=${acceptAgent}`;
		}
	});

	await attempt(
		"s2b-keyset-queue-pages-do-not-skip-tied-timestamps",
		async () => {
			const ids: string[] = [];
			for (let n = 0; n < 5; n++) ids.push((await enqueue()).id);
			// Identical created_at to the microsecond: a timestamp-only cursor loses rows.
			await owner`UPDATE gw_tool_approval SET created_at='2030-01-01T00:00:00.000000Z' WHERE id IN ${owner(ids)}`;
			const seen: string[] = [];
			let cursor: string | undefined;
			let pages = 0;
			do {
				const page = await approvals.queue("alpha", {
					limit: 2,
					...(cursor ? { before: cursor } : {}),
				});
				seen.push(...page.rows.map((r) => String(r.id)));
				cursor = page.next;
				pages++;
			} while (cursor && pages < 100);
			const live = (
				await owner`SELECT id FROM gw_tool_approval WHERE org='alpha' AND state IN ('pending','approved')`
			).map((r) => String(r.id));
			assert.deepEqual(
				[...seen].sort(),
				[...live].sort(),
				"every row exactly once",
			);
			assert.equal(new Set(seen).size, seen.length, "no row repeated");
			for (const id of ids)
				assert.ok(seen.includes(id), `tied row ${id} was skipped`);
			await rejects(
				approvals.queue("alpha", { before: "not-a-cursor" }),
				"invalid_page",
			);
		},
	);

	const dispatchRun = (
		tx: Parameters<ClaimRecheck>[0],
		r: { org: string; actor: string; subject: string },
	) =>
		store.startRunInTransaction(tx, {
			org: r.org,
			actor: r.actor,
			subject: r.subject,
			action: "mcp:status",
			request: `dispatch-${crypto.randomUUID()}`,
			trace: "",
			recoverAfterSeconds: 120,
		});
	const runOutcome = async (id: string) =>
		(await owner`SELECT outcome,terminal_choice FROM gw_run WHERE id=${id}`)[0];
	// The run cannot be closed (its call.* audit row is refused) while every
	// other audit row still lands: the only way a decision is left waiting.
	const whileClosingFails = async <A>(work: () => Promise<A>) => {
		await owner.unsafe(`CREATE FUNCTION fixture_no_closing() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION 'fixture closing outage'; END $$;
			CREATE TRIGGER fixture_no_closing BEFORE INSERT ON gw_audit FOR EACH ROW
			WHEN (NEW.kind IN ('call.completed','call.failed','call.interrupted'))
			EXECUTE FUNCTION fixture_no_closing()`);
		try {
			return await work();
		} finally {
			await owner.unsafe(
				"DROP TRIGGER fixture_no_closing ON gw_audit; DROP FUNCTION fixture_no_closing()",
			);
		}
	};
	const admits = async () => {
		const { runId } = await store.authorize(
			agentCred.raw,
			"alpha",
			"mcp:status",
			"beside",
			"",
		);
		await store.finish(String(runId), "completed");
	};
	const runCount = async () =>
		(await owner`SELECT count(*)::int AS n FROM gw_run`)[0].n as number;

	await attempt(
		"s2b-only-the-winning-claim-creates-a-dispatch-run",
		async () => {
			const made = await enqueue();
			await approvals.decide(made.id, "alpha", human, "accept", "browser");
			const before = await runCount();
			let called = 0;
			// A refused recheck is no winner: onWin never runs and no run exists.
			await rejects(
				approvals.claim(
					made.id,
					"alpha",
					"w-refuse",
					async () => false,
					async (tx, r) => {
						called++;
						return dispatchRun(tx, r);
					},
				),
				"claim_denied",
			);
			assert.equal(called, 0);
			assert.equal(await runCount(), before);
			// Admission refusal inside onWin rolls the whole claim back.
			await rejects(
				approvals.claim(
					made.id,
					"alpha",
					"w-admit",
					async () => true,
					async () => {
						throw new Denied(503, "run_capacity");
					},
				),
				"run_capacity",
			);
			const rolled = await row(made.id);
			assert.equal(
				rolled.state,
				"approved",
				"row stays approved and unclaimed",
			);
			assert.equal(rolled.dispatch_run_id, null);
			assert.equal(await runCount(), before);
			// The winner gets exactly one dispatch run, recorded with the claim.
			const won = await approvals.claim(
				made.id,
				"alpha",
				"w-win",
				async () => true,
				async (tx, r) => dispatchRun(tx, r),
			);
			assert.ok(won.dispatchRunId);
			assert.notEqual(
				won.dispatchRunId,
				won.context.runId,
				"enqueue provenance is not repurposed",
			);
			assert.equal(await runCount(), before + 1);
			const stored = await row(made.id);
			assert.equal(stored.dispatch_run_id, won.dispatchRunId);
			assert.equal(stored.run_id, won.context.runId);
			assert.equal(
				(await runOutcome(String(won.dispatchRunId))).outcome,
				"running",
			);
			const [claimAudit] =
				await owner`SELECT payload FROM gw_audit WHERE kind='tool.approval.claim' AND payload->>'approval'=${made.id}`;
			assert.equal(claimAudit.payload.dispatch_run_id, won.dispatchRunId);
			// A losing claim creates nothing.
			await rejects(
				approvals.claim(
					made.id,
					"alpha",
					"w-late",
					async () => true,
					async (tx, r) => dispatchRun(tx, r),
				),
				"not_claimable",
			);
			assert.equal(await runCount(), before + 1);
			await approvals.report(made.id, "alpha", "w-win", "succeeded");
			// approvedWrite's finally finishes the run the report already closed.
			await store.finish(String(won.dispatchRunId), "completed");
		},
	);

	await attempt("s2b-expired-claim-creates-no-dispatch-run", async () => {
		const made = await enqueue({ ttlSeconds: 1 });
		await approvals.decide(made.id, "alpha", human, "accept", "browser");
		await new Promise((resolve) => setTimeout(resolve, 1300));
		const before = await runCount();
		let called = 0;
		await rejects(
			approvals.claim(
				made.id,
				"alpha",
				"w-exp",
				async () => true,
				async (tx, r) => {
					called++;
					return dispatchRun(tx, r);
				},
			),
			"expired",
		);
		assert.equal(called, 0);
		assert.equal(await runCount(), before);
	});

	await attempt(
		"s2b-report-commits-the-dispatch-runs-terminal-choice",
		async () => {
			for (const [outcome, choice] of [
				["succeeded", "completed"],
				["failed", "failed"],
				["outcome_unknown", "interrupted"],
			] as const) {
				const made = await enqueue();
				await approvals.decide(made.id, "alpha", human, "accept", "browser");
				const won = await approvals.claim(
					made.id,
					"alpha",
					`w-${outcome}`,
					async () => true,
					async (tx, r) => dispatchRun(tx, r),
				);
				await whileClosingFails(() =>
					approvals.report(made.id, "alpha", `w-${outcome}`, outcome),
				);
				// Crash here: nothing called store.finish. The choice is already durable.
				const crashed = await runOutcome(String(won.dispatchRunId));
				assert.equal(crashed.outcome, "running");
				assert.equal(crashed.terminal_choice, choice);
				await rejects(admits(), "terminal_backlog");
				await store.recover();
				assert.equal(
					(await runOutcome(String(won.dispatchRunId))).outcome,
					choice,
					`${outcome}: recovery honours the committed report, not a lease-expiry interruption`,
				);
				const [report] =
					await owner`SELECT payload FROM gw_audit WHERE kind=${`tool.approval.${outcome}`} AND payload->>'approval'=${made.id}`;
				assert.equal(report.payload.dispatch_run_id, won.dispatchRunId);
			}
		},
	);

	await attempt(
		"s2b-recover-interrupts-the-dispatch-run-and-audits-it",
		async () => {
			const made = await enqueue();
			await approvals.decide(made.id, "alpha", human, "accept", "browser");
			const won = await tightApprovals.claim(
				made.id,
				"alpha",
				"w-stale",
				async () => true,
				async (tx, r) => dispatchRun(tx, r),
			);
			await new Promise((resolve) => setTimeout(resolve, 1300));
			await tightApprovals.recover();
			assert.equal((await row(made.id)).state, "outcome_unknown");
			const run = await runOutcome(String(won.dispatchRunId));
			assert.equal(run.outcome, "interrupted");
			const [audit] =
				await owner`SELECT payload FROM gw_audit WHERE kind='tool.approval.outcome_unknown' AND payload->>'approval'=${made.id}`;
			assert.equal(audit.payload.dispatch_run_id, won.dispatchRunId);
			// The report that arrives after recovery is refused, and the run stays interrupted.
			await rejects(
				tightApprovals.report(made.id, "alpha", "w-stale", "succeeded"),
				"not_reportable",
			);
			assert.equal(
				(await runOutcome(String(won.dispatchRunId))).outcome,
				"interrupted",
			);
		},
	);

	await attempt(
		"s2b-recover-crash-between-row-and-finish-still-settles",
		async () => {
			const made = await enqueue();
			await approvals.decide(made.id, "alpha", human, "accept", "browser");
			const won = await tightApprovals.claim(
				made.id,
				"alpha",
				"w-crash",
				async () => true,
				async (tx, r) => dispatchRun(tx, r),
			);
			await new Promise((resolve) => setTimeout(resolve, 1300));
			// Recovery whose finish step dies: only the committed terminal choice remains.
			const dying: GatewayStore = {
				...store,
				finish: async () => {
					throw new Error("crash after the recovery transaction");
				},
			};
			await whileClosingFails(() =>
				createToolApprovals(dying, fixtureKey(), tightLease).recover(),
			);
			const left = await runOutcome(String(won.dispatchRunId));
			assert.equal(left.outcome, "running");
			assert.equal(left.terminal_choice, "interrupted");
			await store.recover();
			assert.equal(
				(await runOutcome(String(won.dispatchRunId))).outcome,
				"interrupted",
			);
		},
	);

	// Between the report (or recovery) and the finish() that follows it, the run
	// is already closed: nobody else in the organization is refused.
	await attempt(
		"s2b-report-and-recovery-close-the-dispatch-run-and-refuse-nobody",
		async () => {
			const claimed = async (from: typeof approvals, worker: string) => {
				const made = await enqueue();
				await approvals.decide(made.id, "alpha", human, "accept", "browser");
				const won = await from.claim(
					made.id,
					"alpha",
					worker,
					async () => true,
					async (tx, r) => dispatchRun(tx, r),
				);
				return { id: made.id, run: String(won.dispatchRunId) };
			};
			for (const [outcome, closed] of [
				["succeeded", "completed"],
				["failed", "failed"],
				["outcome_unknown", "interrupted"],
			] as const) {
				const { id, run } = await claimed(approvals, "w-close");
				await approvals.report(id, "alpha", "w-close", outcome);
				await admits();
				assert.equal((await runOutcome(run)).outcome, closed);
				const events =
					await owner`SELECT kind FROM gw_audit WHERE payload->>'run'=${run} AND kind<>'call.admit'`;
				assert.deepEqual(
					events.map((e) => e.kind),
					[`call.${closed}`],
				);
			}
			// The effect has happened when the connection is lost: its outcome is
			// reported by the second try, not recovered as unknown.
			const torn = await claimed(approvals, "w-torn");
			const held = await owner.begin(async (tx) => {
				await tx`SELECT 1 FROM gw_audit_state WHERE org='alpha' FOR UPDATE`;
				const settled = Promise.allSettled([
					approvals.report(torn.id, "alpha", "w-torn", "succeeded"),
				]);
				for (let i = 0; ; i++) {
					const killed =
						await tx`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename='gateway_runtime' AND wait_event_type='Lock' AND wait_event<>'advisory'`;
					if (killed.length === 1) break;
					assert.ok(i < 1000, "report must wait on the audit row");
					await new Promise((resolve) => setTimeout(resolve, 5));
				}
				return { settled };
			});
			assert.equal((await held.settled)[0].status, "fulfilled");
			assert.equal((await runOutcome(torn.run)).outcome, "completed");
			// A second try after a commit that did arrive records nothing more.
			await approvals.report(torn.id, "alpha", "w-torn", "succeeded");
			const reported =
				await owner`SELECT kind FROM gw_audit WHERE (payload->>'approval'=${torn.id} AND kind='tool.approval.succeeded') OR (payload->>'run'=${torn.run} AND kind='call.completed') ORDER BY kind`;
			assert.deepEqual(
				reported.map((e) => e.kind),
				["call.completed", "tool.approval.succeeded"],
			);
			await admits();
			const { run } = await claimed(tightApprovals, "w-close-stale");
			await new Promise((resolve) => setTimeout(resolve, 1300));
			const dying: GatewayStore = {
				...store,
				finish: async () => {
					throw new Error("crash after the recovery transaction");
				},
			};
			await createToolApprovals(dying, fixtureKey(), tightLease).recover();
			await admits();
			assert.equal((await runOutcome(run)).outcome, "interrupted");
		},
	);

	await attempt(
		"s2b-pending-holds-no-run-and-reconcile-completes-committed-enqueue",
		async () => {
			const made = await enqueue();
			// `enqueue()` here leaves the enqueue run open, as a crash between the
			// approval commit and its finish would.
			const runId = String((await row(made.id)).run_id);
			assert.equal((await runOutcome(runId)).outcome, "running");
			// 16 runs per pass (bounded); earlier groups left others open.
			for (let pass = 0; pass < 20; pass++) await approvals.reconcile();
			assert.equal((await runOutcome(runId)).outcome, "completed");
			const [done] =
				await owner`SELECT payload FROM gw_audit WHERE kind='call.completed' AND payload->>'run'=${runId}`;
			assert.equal(
				done.payload.externalEffect,
				undefined,
				"no effect was possible",
			);
			// A run that no approval row refers to is not reconciled.
			const stray = await store.authorize(
				agentCred.raw,
				"alpha",
				"mcp:status",
				"stray",
				"",
			);
			await approvals.reconcile();
			assert.equal((await runOutcome(String(stray.runId))).outcome, "running");
			await store.finish(String(stray.runId), "completed");
		},
	);

	// PR479-R1-2: the gateway's internal withdrawal is separate from the
	// user-facing decide(): it cancels a delegated row at once, never an
	// already-claimed one, and decide("machine") keeps refusing that row.
	await attempt(
		"system-cancel-withdraws-delegated-row-only-pre-claim",
		async () => {
			const delegation = await store.delegate(human, agent, {
				actions: ["mcp:status"],
				resource: "gateway",
				ttl: 60,
				calls: 4,
			});
			const delegatedEnqueue = async (ttlSeconds = 3600) => {
				const label = `approval-${++sequence}`;
				const admitted = await store.authorize(
					agentCred.raw,
					"alpha",
					"mcp:status",
					label,
					"trace-approval",
					delegation,
				);
				const args = frozenArgs();
				const created = await approvals.enqueue({
					context: {
						org: "alpha",
						actor: admitted.principal.id,
						subject: admitted.subject,
						delegation,
						runId: admitted.runId as string,
						request: label,
						trace: "trace-approval",
					},
					identity: identityOf(args),
					projection: { operation: "resend-emails" },
					frozenArgs: args,
					ttlSeconds,
				});
				return created.id;
			};
			const id = await delegatedEnqueue();
			const pending = await row(id);
			assert.notEqual(
				pending.actor,
				pending.subject,
				"row is delegated-shaped",
			);
			const machineDecide = await approvals
				.decide(id, "alpha", agent, "cancel", "machine")
				.then(
					() => "decided",
					(error: { reason?: string }) => error.reason,
				);
			assert.equal(
				machineDecide,
				"not_found",
				"the user-facing machine decide still refuses a delegated row",
			);
			assert.equal(
				(await row(id)).state,
				"pending",
				"the user-facing machine decide left the delegated row pending",
			);
			await rejects(approvals.systemCancel(id, "beta"), "not_found");
			await approvals.systemCancel(id, "alpha");
			assert.equal(
				(await row(id)).state,
				"cancelled",
				"the internal withdrawal cancels a delegated pending row at once",
			);
			const [audit] =
				await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind='tool.approval.cancel' AND payload->>'approval'=${id} AND payload->>'deciderKind'='system'`;
			assert.equal(audit.n, 1, "exactly one system cancel audit row");
			const repeated = await approvals.systemCancel(id, "alpha").then(
				() => "withdrawn-again",
				(error: { reason?: string }) => error.reason,
			);
			assert.equal(
				repeated,
				"already_decided",
				"a second withdrawal of a cancelled row is refused",
			);
			const claimed = await delegatedEnqueue();
			await approvals.decide(claimed, "alpha", human, "accept", "browser");
			await approvals.claim(claimed, "alpha", "worker-sc", async () => true);
			const claimedWithdrawal = await approvals
				.systemCancel(claimed, "alpha")
				.then(
					() => "withdrawn",
					(error: { reason?: string }) => error.reason,
				);
			assert.equal(
				claimedWithdrawal,
				"already_decided",
				"a claimed row is never withdrawn by the internal path",
			);
			assert.equal(
				(await row(claimed)).state,
				"dispatching",
				"a claimed row is never withdrawn by the internal path",
			);
			await approvals.report(claimed, "alpha", "worker-sc", "failed");
			// An expired row is refused, but the expiry itself commits first.
			const stale = await delegatedEnqueue(1);
			await new Promise((r) => setTimeout(r, 1300));
			await rejects(approvals.systemCancel(stale, "alpha"), "expired");
			assert.equal(
				(await row(stale)).state,
				"expired",
				"the refused expired withdrawal still commits the expired transition",
			);
		},
	);

	await attempt(
		"a-completion-asks-the-pool-for-no-second-connection",
		async () => {
			// The single-connection transaction law, as Multica #14252 proved it:
			// the approval's whole life — authorize, enqueue, decide, claim,
			// report — runs on a pool with one connection. Every statement inside
			// a transaction takes that transaction's own connection; a check that
			// reached the pool mid-transaction would hold the only one while
			// waiting for a second that never comes.
			const one = postgres(runtimeDsn, { max: 1, onnotice: () => {} });
			const oneStore = gatewayStore(one);
			const oneApprovals = createToolApprovals(oneStore, fixtureKey(), bounds);
			try {
				const label = `approval-${++sequence}`;
				const admitted = await oneStore.authorize(
					agentCred.raw,
					"alpha",
					"mcp:status",
					label,
					"trace-one",
				);
				const args = frozenArgs();
				const identity = identityOf(args);
				const created = await oneApprovals.enqueue({
					context: {
						org: "alpha",
						actor: admitted.principal.id,
						subject: admitted.subject,
						runId: admitted.runId as string,
						request: label,
						trace: "trace-one",
					},
					identity,
					projection: {
						operation: identity.operation,
						effectClass: identity.effectClass,
						recipients: 1,
					},
					frozenArgs: args,
					ttlSeconds: 3600,
				});
				await oneApprovals.decide(
					created.id,
					"alpha",
					human,
					"accept",
					"browser",
				);
				const payload = await oneApprovals.claim(
					created.id,
					"alpha",
					"worker-one",
					async () => true,
				);
				assert.deepEqual(payload.args, args);
				await oneApprovals.report(
					created.id,
					"alpha",
					"worker-one",
					"succeeded",
				);
				assert.equal((await row(created.id)).state, "succeeded");
			} finally {
				await one.end();
			}
		},
	);
	await attempt("thirty-completions-on-a-small-pool", async () => {
		// Multica's failing shape: 30 and 50 concurrent completions sank a
		// three-second limit when each in-flight transaction asked the pool for
		// a second connection, because enough overlap self-deadlocks the pool.
		// Thirty whole lives over the shared four-connection pool, inside a
		// deadline that such a deadlock would break.
		const deadline = Date.now() + 30_000;
		await Promise.all(
			Array.from({ length: 30 }, async () => {
				const { id, args } = await enqueue();
				await approvals.decide(id, "alpha", human, "accept", "browser");
				const payload = await approvals.claim(
					id,
					"alpha",
					"worker-race",
					async () => true,
				);
				assert.deepEqual(payload.args, args);
				await approvals.report(id, "alpha", "worker-race", "succeeded");
				assert.equal((await row(id)).state, "succeeded");
			}),
		);
		assert.ok(
			Date.now() < deadline,
			"thirty completions finished inside the deadline",
		);
	});

	if (reds.length) {
		console.log(
			`TOOL APPROVAL CHECK RED ${reds.length} of ${checks.length + reds.length} groups`,
		);
		for (const red of reds) console.log(`RED-GROUP ${red}`);
		process.exitCode = 1;
	} else {
		console.log(`TOOL APPROVAL CHECK PASSED ${checks.length} groups`);
	}
} finally {
	await sql.end();
	await owner.end();
}
