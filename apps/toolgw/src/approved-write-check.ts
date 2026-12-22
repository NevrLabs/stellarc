import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import postgres from "postgres";
import { z } from "zod";
import {
	Denied,
	gatewaySchema,
	gatewayStore,
	type VerifiedIdentity,
} from "../../../packages/core-auth/src/store";
import { toolApprovalSchema } from "../../../packages/core-auth/src/tool-approval-schema";
import { approvedWrite } from "./approved-write";
import { createToolApprovals } from "./tool-approval";

const { SPIKE_OWNER_DSN, SPIKE_RUNTIME_DSN } = process.env;
assert.ok(
	SPIKE_OWNER_DSN && SPIKE_RUNTIME_DSN,
	"disposable PostgreSQL required",
);
const owner = postgres(SPIKE_OWNER_DSN, { onnotice: () => {} });
const sql = postgres(SPIKE_RUNTIME_DSN, { max: 1, onnotice: () => {} });
const org = "alpha";
const operator = "human";
const scope = "mcp:fixture-write";
let sends = 0;
let loseReply = false;
let beforeClaim: (() => Promise<void>) | undefined;
let afterClaim: (() => Promise<void>) | undefined;
let resolverCalls = 0;
let failCredentialResolution = false;
const sentBodies: string[] = [];
const arrivedBodies: string[] = [];
const heldSinkBodies = new Set<string>();
const sinkReleases = new Map<string, (() => void)[]>();
const sinkWaiters: { body: string; resolve: () => void }[] = [];
const waitForSinkBody = (body: string) =>
	new Promise<void>((resolve) => {
		sinkWaiters.push({ body, resolve });
	});
const releaseSinkBody = (body: string) => {
	heldSinkBodies.delete(body);
	for (const release of sinkReleases.get(body) ?? []) release();
	sinkReleases.delete(body);
};
const sink = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	fetch: async (request) => {
		if (
			new URL(request.url).pathname !== "/sink" ||
			request.method !== "POST" ||
			request.headers.get("authorization") !== "Bearer loopback-fixture-key"
		)
			return new Response(null, { status: 400 });
		const text = await request.text();
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			return new Response(null, { status: 400 });
		}
		arrivedBodies.push(text);
		const note =
			typeof parsed === "object" && parsed !== null
				? (parsed as { note?: unknown }).note
				: undefined;
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			Object.keys(parsed).length !== 1 ||
			typeof note !== "string" ||
			note.length < 1 ||
			note.length > 64 ||
			note.trim() !== note
		)
			return new Response(null, { status: 400 });
		sends++;
		sentBodies.push(text);
		for (let index = sinkWaiters.length - 1; index >= 0; index--) {
			if (sinkWaiters[index].body === text) {
				const [waiter] = sinkWaiters.splice(index, 1);
				waiter.resolve();
			}
		}
		if (heldSinkBodies.has(text)) {
			await new Promise<void>((resolve) => {
				const releases = sinkReleases.get(text) ?? [];
				releases.push(resolve);
				sinkReleases.set(text, releases);
			});
		}
		return loseReply
			? new Response("reply lost", { status: 503 })
			: Response.json({ accepted: true });
	},
});
try {
	await owner.unsafe(gatewaySchema);
	await owner.unsafe(toolApprovalSchema);
	await owner`CREATE ROLE gateway_runtime LOGIN PASSWORD 'disposable-only'`;
	await owner`GRANT USAGE ON SCHEMA public TO gateway_runtime`;
	await owner`GRANT SELECT,INSERT,UPDATE ON gw_principal,gw_credential,gw_delegation,gw_run,gw_audit_state,gw_tool_approval TO gateway_runtime`;
	await owner`GRANT SELECT ON gw_installation TO gateway_runtime`;
	await owner`GRANT SELECT,INSERT ON gw_audit TO gateway_runtime`;
	const store = gatewayStore(
		sql,
		undefined,
		new Map([[org, new Set([scope])]]),
	);
	await store.bootstrap(operator, "fixture-human", org);
	const agent = await store.createAgent(operator, [scope]);
	const credential = await store.issue(operator, agent);
	const other = await store.createAgent(operator, [scope]);
	const otherCredential = await store.issue(operator, other);
	const key = new Uint8Array(32).fill(1);
	const seal = (aad: string, plaintext: string) => {
		const iv = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", key, iv);
		cipher.setAAD(Buffer.from(aad, "utf8"));
		const ct = Buffer.concat([
			cipher.update(plaintext, "utf8"),
			cipher.final(),
		]);
		return JSON.stringify({
			v: 1,
			alg: "aes-256-gcm",
			iv: iv.toString("base64"),
			tag: cipher.getAuthTag().toString("base64"),
			ct: ct.toString("base64"),
		});
	};
	const bounds = {
		maxPayloadBytes: 2048,
		maxProjectionBytes: 1024,
		maxPendingPerOrg: 8,
		claimLeaseSeconds: 20,
	};
	const approvals = createToolApprovals(store, key, bounds);
	const connection = {
		org,
		scope,
		connection: "fixture-1",
		name: "write_fixture",
		plan: {
			revision: "v1",
			endpoint: sink.url.origin,
			fixtureLoopback: true,
			method: "POST",
			pathTemplate: "/sink",
			body: z.strictObject({
				note: z.string().trim().min(1).max(64),
			}),
			credential: { handle: "fixture", header: "authorization" },
			effectClass: "irreversible",
		} as const,
		resolveCredential: async () => {
			resolverCalls++;
			if (failCredentialResolution)
				throw new Error("fixture credential resolution failed");
			return "Bearer loopback-fixture-key";
		},
		// No issuer identity reaches these cases: a re-ask returns what was
		// admitted. The issuer case at the end supplies its own.
		recheck: (identity: VerifiedIdentity) => Promise.resolve(identity),
	};
	const tightApprovals = createToolApprovals(store, key, {
		...bounds,
		claimLeaseSeconds: 5,
	});
	assert.throws(() => approvedWrite(store, tightApprovals, connection), {
		message: "Approval claim lease must exceed executor deadline",
	});
	const claimSeam = {
		...approvals,
		claim: async (...args: Parameters<typeof approvals.claim>) => {
			await beforeClaim?.();
			const payload = await approvals.claim(...args);
			await afterClaim?.();
			return payload;
		},
	};
	const write = approvedWrite(store, claimSeam, connection);
	let invocation = 0;
	const argsFor = (note: string) => ({ body: { note } });
	const startWith = (raw: string, note = `frozen-note-${++invocation}`) =>
		write.request(raw, crypto.randomUUID(), "", argsFor(note));
	const start = (note?: string) => startWith(credential.raw, note);
	const accept = (id: string) =>
		approvals.decide(id, org, operator, "accept", "browser");
	const resumeWith = (raw: string, id: string) => write.resume(raw, id);
	const resume = (id: string) => resumeWith(credential.raw, id);
	const state = async (id: string) => (await approvals.detail(org, id)).state;
	const approvalCount = async () =>
		(await owner`SELECT count(*)::int AS n FROM gw_tool_approval`)[0].n;
	const beforeInvalid = await approvalCount();
	for (const invalid of [
		{},
		{ body: {} },
		{ body: { note: "x".repeat(65) } },
		{ body: { note: "valid", extra: true } },
		{ body: { note: "valid" }, extra: true },
	])
		await assert.rejects(
			write.request(credential.raw, crypto.randomUUID(), "", invalid),
			{ reason: "invalid_arguments" },
		);
	assert.equal(await approvalCount(), beforeInvalid);
	assert.equal(sends, 0);
	console.log("PASS approved-write-g2-invalid-args-refused-before-enqueue");

	const first = await start("  frozen-note-first  ");
	assert.equal(await state(first.id), "pending");
	const projection = (await approvals.detail(org, first.id)).projection;
	assert.deepEqual(projection.arguments, { body: { note: "[redacted]" } });
	assert.ok(!JSON.stringify(projection).includes("frozen-note-first"));
	console.log("PASS approved-write-g2-projection-redacts-frozen-args");
	await assert.rejects(resume(first.id), { reason: "not_approved" });
	assert.equal(resolverCalls, 0);
	assert.equal(sends, 0);
	await accept(first.id);
	await assert.rejects(
		write.resume(credential.raw, first.id, argsFor("caller-controlled")),
		{ reason: "resume_args_rejected" },
	);
	assert.equal(await state(first.id), "approved");
	assert.equal(resolverCalls, 0);
	assert.equal(sends, 0);
	console.log("PASS approved-write-g2-resume-rejects-caller-args");
	await assert.rejects(write.resume(otherCredential.raw, first.id), {
		reason: "not_found",
	});
	assert.equal(resolverCalls, 0);
	for (const override of [
		{ connection: "fixture-2" },
		{ plan: { ...connection.plan, revision: "v2" } },
		{ plan: { ...connection.plan, pathTemplate: "/changed" } },
	]) {
		const reconfigured = approvedWrite(store, claimSeam, {
			...connection,
			...override,
		});
		await assert.rejects(reconfigured.resume(credential.raw, first.id), {
			reason: "claim_denied",
		});
	}
	assert.equal(resolverCalls, 0);
	assert.equal(sends, 0);
	assert.equal(await state(first.id), "approved");
	console.log(
		"PASS approved-write-g2-current-connection-revision-path-recheck",
	);
	console.log("PASS approved-write-g2-no-credential-before-claim-authority");
	const beforeSuccessfulResume = resolverCalls;
	const race = await Promise.allSettled([resume(first.id), resume(first.id)]);
	assert.equal(
		race.filter(
			(item) => item.status === "fulfilled" && item.value === "succeeded",
		).length,
		1,
	);
	assert.equal(race.filter((item) => item.status === "rejected").length, 1);
	assert.equal(await state(first.id), "succeeded");
	assert.equal(resolverCalls, beforeSuccessfulResume + 1);
	await assert.rejects(
		approvals.decide(first.id, org, operator, "cancel", "browser"),
		{
			reason: "already_decided",
		},
	);
	assert.equal(sends, 1);
	assert.deepEqual(sentBodies, ['{"note":"frozen-note-first"}']);
	console.log("PASS approved-write-g2-resume-uses-only-decrypted-frozen-args");
	console.log("PASS approved-write-pause-binding-and-single-send");

	const provenanceTampered = await start("provenance-original");
	await accept(provenanceTampered.id);
	const provenanceStored = (
		await owner`SELECT operation,binding,request_digest,context_digest FROM gw_tool_approval WHERE id=${provenanceTampered.id}`
	)[0];
	const provenanceIdentity = {
		operation: provenanceStored.operation,
		revision: "v1",
		method: "POST",
		effectClass: "irreversible",
		requestDigest: provenanceStored.request_digest,
		binding: provenanceStored.binding,
	};
	const provenanceEnvelope = seal(
		provenanceStored.context_digest,
		JSON.stringify({
			identity: provenanceIdentity,
			args: argsFor("provenance-tampered"),
		}),
	);
	await owner`UPDATE gw_tool_approval SET envelope=${provenanceEnvelope} WHERE id=${provenanceTampered.id}`;
	const beforeProvenanceTamperSends = sends;
	await assert.rejects(resume(provenanceTampered.id), {
		reason: "claim_denied",
	});
	assert.equal(sends, beforeProvenanceTamperSends);
	assert.equal(await state(provenanceTampered.id), "approved");
	console.log("PASS approved-write-g2-provenance-tampered-envelope-zero-send");

	const beforeTamperedResumes = resolverCalls;
	for (const tamperArgs of [
		argsFor("tampered-valid-note"),
		{ body: { note: "x".repeat(65) } },
	]) {
		const tampered = await start();
		await accept(tampered.id);
		const stored = (
			await owner`SELECT operation,binding,request_digest,context_digest FROM gw_tool_approval WHERE id=${tampered.id}`
		)[0];
		const identity = {
			operation: stored.operation,
			revision: "v1",
			method: "POST",
			effectClass: "irreversible",
			requestDigest: stored.request_digest,
			binding: stored.binding,
		};
		const envelope = seal(
			stored.context_digest,
			JSON.stringify({ identity, args: tamperArgs }),
		);
		await owner`UPDATE gw_tool_approval SET envelope=${envelope} WHERE id=${tampered.id}`;
		await assert.rejects(resume(tampered.id), { reason: "claim_denied" });
		assert.equal(await state(tampered.id), "approved");
	}
	assert.equal(resolverCalls, beforeTamperedResumes);
	assert.equal(sends, 1);
	console.log(
		"PASS approved-write-g2-tampered-envelope-zero-sends-claim-denied",
	);

	const ambiguous = await start();
	await accept(ambiguous.id);
	loseReply = true;
	assert.equal(await resume(ambiguous.id), "outcome_unknown");
	await assert.rejects(resume(ambiguous.id), { reason: "not_claimable" });
	assert.equal(await state(ambiguous.id), "outcome_unknown");
	// The dispatch run (not the enqueue run, which finished when the approval
	// committed) carries the uncertain outcome.
	const ambiguousDetail = await approvals.detail(org, ambiguous.id);
	const ambiguousRun = ambiguousDetail.dispatch_run_id;
	assert.ok(ambiguousRun, "a claimed approval has a dispatch run");
	assert.notEqual(ambiguousRun, ambiguousDetail.run_id);
	const [ambiguousEnqueue] =
		await owner`SELECT outcome FROM gw_run WHERE id=${ambiguousDetail.run_id}`;
	assert.equal(ambiguousEnqueue.outcome, "completed");
	const terminal = await owner`
		SELECT r.outcome, a.kind, a.payload->>'externalEffect' AS effect
		FROM gw_run r JOIN gw_audit a ON a.payload->>'run'=r.id::text
		WHERE r.id=${ambiguousRun} AND a.kind IN ('call.failed','call.interrupted','call.completed')`;
	assert.deepEqual(Array.from(terminal), [
		{ outcome: "interrupted", kind: "call.interrupted", effect: "unknown" },
	]);
	assert.equal(sends, 2);
	loseReply = false;
	console.log("PASS approved-write-uncertain-outcome-no-replay");

	const beforeLateClaim = resolverCalls;
	const delayed = await start();
	await accept(delayed.id);
	// Delay COMMIT, not the authority callback: the claim UPDATE has won,
	// but the executor must not send if the committed claim arrives too late.
	await owner`CREATE FUNCTION hold_fixture_claim() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(6); RETURN NEW; END $$`;
	await owner`CREATE CONSTRAINT TRIGGER hold_fixture_claim AFTER UPDATE ON gw_tool_approval DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.state='dispatching') EXECUTE FUNCTION hold_fixture_claim()`;
	assert.equal(await resume(delayed.id), "failed");
	assert.equal(resolverCalls, beforeLateClaim);
	const delayedApproval = await approvals.detail(org, delayed.id);
	assert.equal(delayedApproval.state, "failed");
	const [delayedRun] =
		await owner`SELECT outcome FROM gw_run WHERE id=${delayedApproval.dispatch_run_id}`;
	assert.equal(delayedRun.outcome, "failed");
	await assert.rejects(resume(delayed.id), { reason: "not_claimable" });
	assert.equal(sends, 2);
	await owner`DROP TRIGGER hold_fixture_claim ON gw_tool_approval`;
	console.log("PASS approved-write-late-claim-settled-without-send");

	const unresolvable = await start();
	await accept(unresolvable.id);
	const beforeUnresolvable = resolverCalls;
	const sendsBeforeUnresolvable = sends;
	failCredentialResolution = true;
	try {
		assert.equal(await resume(unresolvable.id), "failed");
	} finally {
		failCredentialResolution = false;
	}
	assert.equal(resolverCalls, beforeUnresolvable + 1);
	assert.equal(sends, sendsBeforeUnresolvable);
	const unresolvableApproval = await approvals.detail(org, unresolvable.id);
	assert.equal(unresolvableApproval.state, "failed");
	const [unresolvableRun] =
		await owner`SELECT outcome FROM gw_run WHERE id=${unresolvableApproval.dispatch_run_id}`;
	assert.equal(unresolvableRun.outcome, "failed");
	console.log(
		"PASS approved-write-g2-credential-failure-after-claim-settles-failed",
	);

	const cancelled = await start();
	await accept(cancelled.id);
	const beforeCancelled = resolverCalls;
	beforeClaim = () =>
		approvals.decide(cancelled.id, org, operator, "cancel", "browser");
	try {
		await assert.rejects(resume(cancelled.id), { reason: "not_claimable" });
		assert.equal(await state(cancelled.id), "cancelled");
		assert.equal(resolverCalls, beforeCancelled);
		assert.equal(sends, 2);
	} finally {
		beforeClaim = undefined;
	}
	console.log("PASS approved-write-cancel-before-claim");

	const revoked = await start();
	await accept(revoked.id);
	const beforeRevoked = resolverCalls;
	beforeClaim = () => store.revoke(operator, credential.id);
	try {
		await assert.rejects(resume(revoked.id), { reason: "claim_denied" });
		assert.equal(await state(revoked.id), "approved");
		assert.equal(resolverCalls, beforeRevoked);
		assert.equal(sends, 2);
	} finally {
		beforeClaim = undefined;
	}
	const events =
		await owner`SELECT kind, payload->>'approval' AS approval FROM gw_audit WHERE kind IN ('tool.approval.claim','tool.approval.succeeded','tool.approval.outcome_unknown','tool.approval.failed') ORDER BY seq`;
	assert.deepEqual(Array.from(events), [
		{ kind: "tool.approval.claim", approval: first.id },
		{ kind: "tool.approval.succeeded", approval: first.id },
		{ kind: "tool.approval.claim", approval: ambiguous.id },
		{ kind: "tool.approval.outcome_unknown", approval: ambiguous.id },
		{ kind: "tool.approval.claim", approval: delayed.id },
		{ kind: "tool.approval.failed", approval: delayed.id },
		{ kind: "tool.approval.claim", approval: unresolvable.id },
		{ kind: "tool.approval.failed", approval: unresolvable.id },
	]);
	console.log("PASS approved-write-final-recheck-and-durable-audit");

	const sequentialA = await startWith(otherCredential.raw, "sequential-a");
	const sequentialB = await startWith(otherCredential.raw, "sequential-b");
	assert.equal(await state(sequentialA.id), "pending");
	assert.equal(await state(sequentialB.id), "pending");
	await accept(sequentialA.id);
	await accept(sequentialB.id);
	const beforeSequentialBodies = sentBodies.length;
	const beforeSequentialResolvers = resolverCalls;
	assert.equal(
		await resumeWith(otherCredential.raw, sequentialB.id),
		"succeeded",
	);
	assert.equal(resolverCalls, beforeSequentialResolvers + 1);
	assert.equal(
		await resumeWith(otherCredential.raw, sequentialA.id),
		"succeeded",
	);
	assert.equal(resolverCalls, beforeSequentialResolvers + 2);
	assert.deepEqual(sentBodies.slice(beforeSequentialBodies), [
		'{"note":"sequential-b"}',
		'{"note":"sequential-a"}',
	]);
	console.log("PASS approved-write-g2-provenance-sequential-b-then-a");

	const interleavedA = await startWith(otherCredential.raw, "interleaved-a");
	const interleavedB = await startWith(otherCredential.raw, "interleaved-b");
	await accept(interleavedA.id);
	await accept(interleavedB.id);
	const interleavedABody = '{"note":"interleaved-a"}';
	const interleavedBBody = '{"note":"interleaved-b"}';
	heldSinkBodies.add(interleavedABody);
	heldSinkBodies.add(interleavedBBody);
	const beforeInterleavedBodies = sentBodies.length;
	const interleavedArrivals = Promise.all([
		waitForSinkBody(interleavedABody),
		waitForSinkBody(interleavedBBody),
	]);
	const interleavedARun = resumeWith(otherCredential.raw, interleavedA.id);
	const interleavedBRun = resumeWith(otherCredential.raw, interleavedB.id);
	await interleavedArrivals;
	assert.deepEqual(
		new Set(sentBodies.slice(beforeInterleavedBodies)),
		new Set([interleavedABody, interleavedBBody]),
	);
	releaseSinkBody(interleavedBBody);
	const firstInterleavedCompletion = await Promise.race([
		interleavedARun.then(() => "a"),
		interleavedBRun.then(() => "b"),
	]);
	assert.equal(firstInterleavedCompletion, "b");
	releaseSinkBody(interleavedABody);
	assert.equal(await interleavedARun, "succeeded");
	assert.equal(await interleavedBRun, "succeeded");
	console.log("PASS approved-write-g2-provenance-interleaved-run-identity");

	const mutableInput = argsFor("  mutable-original  ");
	const mutable = await write.request(
		otherCredential.raw,
		crypto.randomUUID(),
		"",
		mutableInput,
	);
	mutableInput.body.note = "caller-mutated";
	await accept(mutable.id);
	const beforeMutableBodies = sentBodies.length;
	assert.equal(await resumeWith(otherCredential.raw, mutable.id), "succeeded");
	assert.deepEqual(sentBodies.slice(beforeMutableBodies), [
		'{"note":"mutable-original"}',
	]);
	console.log("PASS approved-write-g2-caller-input-mutation-after-request");

	let mutatePostReleaseNote = false;
	const postReleaseNote = z
		.string()
		.overwrite((value) => {
			const trimmed = value.trim();
			return mutatePostReleaseNote ? `${trimmed}-drifted` : trimmed;
		})
		.min(1)
		.max(64);
	const postReleaseWrite = approvedWrite(store, claimSeam, {
		...connection,
		plan: {
			...connection.plan,
			body: z.strictObject({ note: postReleaseNote }),
		},
	});
	const postRelease = await postReleaseWrite.request(
		otherCredential.raw,
		crypto.randomUUID(),
		"",
		argsFor("  post-release-note  "),
	);
	await accept(postRelease.id);
	const beforePostReleaseArrivals = arrivedBodies.length;
	const beforePostReleaseSends = sends;
	afterClaim = async () => {
		mutatePostReleaseNote = true;
	};
	try {
		assert.equal(
			await postReleaseWrite.resume(otherCredential.raw, postRelease.id),
			"failed",
		);
	} finally {
		afterClaim = undefined;
		mutatePostReleaseNote = false;
	}
	assert.equal(arrivedBodies.length, beforePostReleaseArrivals);
	assert.equal(sends, beforePostReleaseSends);
	assert.equal(await state(postRelease.id), "failed");
	console.log("PASS approved-write-g2-post-release-identity-compare-zero-send");

	const schemaDrift = await startWith(otherCredential.raw, "schema-drift-note");
	await accept(schemaDrift.id);
	const tightened = approvedWrite(store, claimSeam, {
		...connection,
		plan: {
			...connection.plan,
			body: z.strictObject({
				note: z.string().trim().min(1).max(32),
			}),
		},
	});
	const beforeSchemaDrift = resolverCalls;
	const sendsBeforeSchemaDrift = sends;
	await assert.rejects(tightened.resume(otherCredential.raw, schemaDrift.id), {
		reason: "claim_denied",
	});
	assert.equal(resolverCalls, beforeSchemaDrift);
	assert.equal(sends, sendsBeforeSchemaDrift);
	assert.equal(await state(schemaDrift.id), "approved");
	console.log("PASS approved-write-g2-body-schema-drift-claim-denied");

	// An issuer identity is asked its live decision again before the claim's
	// lock. Whatever that answer is, the locked recheck sees it.
	let decision: "stands" | "refused" | "revoked" | "unavailable" = "stands";
	let reasks = 0;
	const issuerIdentity: VerifiedIdentity = {
		issuer: "stellarc-auth",
		org,
		subject: "alice",
		sid: "issuer-fixture-session",
		permissions: [scope],
	};
	const issuerWrite = approvedWrite(store, claimSeam, {
		...connection,
		recheck: async (identity) => {
			reasks++;
			assert.equal(
				identity,
				issuerIdentity,
				"the re-ask starts from the identity admitted for this write",
			);
			if (decision === "stands") return identity;
			if (decision === "revoked") return { ...identity, permissions: [] };
			return {
				...identity,
				failure:
					decision === "refused"
						? new Denied(403, "issuer_decision_denied")
						: new Denied(503, "issuer_unavailable"),
			};
		},
	});
	const issuerStart = (note: string) =>
		issuerWrite.request(issuerIdentity, crypto.randomUUID(), "", argsFor(note));
	const counters = () => ({ reasks, sends, resolvers: resolverCalls });
	const standing = await issuerStart("issuer-stands");
	await accept(standing.id);
	const beforeStanding = counters();
	assert.equal(
		await issuerWrite.resume(issuerIdentity, standing.id),
		"succeeded",
	);
	assert.equal(reasks, beforeStanding.reasks + 1, "one re-ask before the lock");
	assert.equal(sends, beforeStanding.sends + 1, "a decision that stands sends");
	for (const [which, note] of [
		["refused", "issuer-refused"],
		["revoked", "issuer-revoked"],
		["unavailable", "issuer-unavailable"],
	] as const) {
		decision = which;
		const held = await issuerStart(note);
		await accept(held.id);
		// Read through a function: the counters are narrowed by earlier strict
		// assertions, and a loop would carry that back into their own reads.
		const before = counters();
		// The claim's lock is the gateway's authority lock: the re-ask must
		// already have happened when the claim starts. Observed inside the
		// hook, asserted after: a rejection there is swallowed by resume().
		const reasksBefore = reasks;
		let askedBeforeClaim: boolean | undefined;
		beforeClaim = async () => {
			askedBeforeClaim = reasks === reasksBefore + 1;
		};
		try {
			await assert.rejects(issuerWrite.resume(issuerIdentity, held.id));
		} finally {
			beforeClaim = undefined;
		}
		assert.equal(
			askedBeforeClaim,
			true,
			`${which}: the decision was asked before the claim's lock`,
		);
		assert.equal(
			reasks,
			before.reasks + 1,
			`${which}: the decision was asked once`,
		);
		assert.equal(
			resolverCalls,
			before.resolvers,
			`${which}: no credential was resolved`,
		);
		assert.equal(sends, before.sends, `${which}: nothing was sent`);
		assert.notEqual(
			await state(held.id),
			"succeeded",
			`${which}: not succeeded`,
		);
	}
	decision = "stands";
	console.log(
		"PASS approved-write-issuer-recheck-asks-the-live-decision-before-the-lock",
	);

	// --- S2b: run lifecycle, caller signal, resume outcomes, digest ----------
	// Earlier cases leave pending/approved rows behind; the per-org cap of 8 is
	// not under test here.
	await owner`UPDATE gw_tool_approval SET state='cancelled' WHERE state IN ('pending','approved')`;
	// Fresh caller: the earlier cases revoke and re-scope the original agent.
	const s2bAgent = await store.createAgent(operator, [scope]);
	const s2bCredential = await store.issue(operator, s2bAgent);
	const startS2b = (note?: string) => startWith(s2bCredential.raw, note);
	const runState = async (id: unknown) =>
		(
			await owner`SELECT outcome,terminal_choice FROM gw_run WHERE id=${String(id)}`
		)[0];
	const detail = (id: string) => approvals.detail(org, id);

	// Enqueue: the admission run is finished as soon as the approval commits, so
	// a pending approval holds no run slot and cannot trip terminal_backlog.
	const lifecycle = await startS2b("lifecycle-note");
	const lifecycleRow = await detail(lifecycle.id);
	assert.equal(lifecycleRow.state, "pending");
	assert.equal((await runState(lifecycleRow.run_id)).outcome, "completed");
	assert.equal(lifecycleRow.dispatch_run_id, null);
	const [{ held }] =
		await owner`SELECT count(*)::int AS held FROM gw_run WHERE outcome='running'`;
	assert.equal(held, 0, "no run is held by a pending approval");
	// Many pending approvals do not crowd out ordinary admission.
	for (let n = 0; n < 6; n++) await startS2b(`pending-${n}`);
	await store
		.authorize(s2bCredential.raw, org, scope, crypto.randomUUID(), "")
		.then((admitted) => store.finish(String(admitted.runId), "completed"));
	console.log("PASS approved-write-s2b-pending-holds-no-run-and-no-backlog");

	// resume(): pending -> same projection; denied; cancelled; unknown/foreign.
	const pendingResult = await write.outcomeOf(s2bCredential.raw, lifecycle.id);
	assert.equal(pendingResult.status, "pending");
	assert.equal(
		(pendingResult as { requestId: string }).requestId,
		lifecycle.id,
	);
	assert.equal(await state(lifecycle.id), "pending", "resume decides nothing");
	const foreign = await write.outcomeOf(otherCredential.raw, lifecycle.id);
	const unknownId = await write.outcomeOf(
		s2bCredential.raw,
		"00000000-0000-4000-8000-000000000000",
	);
	const malformed = await write.outcomeOf(
		s2bCredential.raw,
		"not-a-request-id",
	);
	assert.deepEqual(foreign, { status: "unavailable", reason: "not_found" });
	assert.deepEqual(unknownId, foreign, "unknown looks like someone else's");
	assert.deepEqual(malformed, foreign, "malformed looks like unknown");
	// Each ownership column must refuse on its own: the row names the caller
	// in one column and someone else in the other.
	for (const [actorCol, subjectCol] of [
		[other, undefined],
		[undefined, other],
	]) {
		const split = await startS2b("split-owner-note");
		if (actorCol)
			await owner`UPDATE gw_tool_approval SET actor=${actorCol} WHERE id=${split.id}`;
		if (subjectCol)
			await owner`UPDATE gw_tool_approval SET subject=${subjectCol} WHERE id=${split.id}`;
		assert.deepEqual(
			await write.outcomeOf(s2bCredential.raw, split.id),
			foreign,
			"a half-owned approval answers like an unknown one",
		);
		await owner`UPDATE gw_tool_approval SET state='cancelled' WHERE id=${split.id}`;
	}
	const declined = await startS2b("declined-note");
	await approvals.decide(declined.id, org, operator, "decline", "browser");
	assert.deepEqual(await write.outcomeOf(s2bCredential.raw, declined.id), {
		status: "denied",
	});
	const withdrawn = await startS2b("withdrawn-note");
	await approvals.decide(withdrawn.id, org, operator, "cancel", "browser");
	assert.deepEqual(await write.outcomeOf(s2bCredential.raw, withdrawn.id), {
		status: "cancelled",
	});
	const sendsBeforeOutcomes = sends;
	console.log(
		"PASS approved-write-s2b-resume-pending-denied-cancelled-unavailable",
	);

	// completed, then settled: the second resume cannot dispatch again.
	const done = await startS2b("completed-note");
	await accept(done.id);
	const completed = await write.outcomeOf(s2bCredential.raw, done.id);
	assert.deepEqual(completed, {
		status: "completed",
		value: { accepted: true },
	});
	assert.equal(sends, sendsBeforeOutcomes + 1);
	const doneRow = await detail(done.id);
	assert.equal((await runState(doneRow.dispatch_run_id)).outcome, "completed");
	assert.deepEqual(await write.outcomeOf(s2bCredential.raw, done.id), {
		status: "unavailable",
		reason: "settled",
	});
	assert.equal(sends, sendsBeforeOutcomes + 1, "no duplicate dispatch");
	console.log(
		"PASS approved-write-s2b-resume-completed-once-and-settles-dispatch-run",
	);

	// busy: a second resume while the first is dispatching.
	const busy = await startS2b("busy-note");
	await accept(busy.id);
	const busyBody = '{"note":"busy-note"}';
	heldSinkBodies.add(busyBody);
	const arrived = waitForSinkBody(busyBody);
	const firstResume = write.outcomeOf(s2bCredential.raw, busy.id);
	await arrived;
	assert.deepEqual(await write.outcomeOf(s2bCredential.raw, busy.id), {
		status: "busy",
	});
	releaseSinkBody(busyBody);
	assert.equal((await firstResume).status, "completed");
	console.log("PASS approved-write-s2b-resume-busy-while-dispatching");

	// outcome-unknown: the reply is lost after the send; the run is interrupted.
	const unknown = await startS2b("unknown-note");
	await accept(unknown.id);
	loseReply = true;
	try {
		const result = await write.outcomeOf(s2bCredential.raw, unknown.id);
		assert.equal(result.status, "outcome-unknown");
		assert.match((result as { warning: string }).warning, /not retried/);
	} finally {
		loseReply = false;
	}
	const unknownRow = await detail(unknown.id);
	assert.equal(
		(await runState(unknownRow.dispatch_run_id)).outcome,
		"interrupted",
	);
	assert.equal(
		(await write.outcomeOf(s2bCredential.raw, unknown.id)).status,
		"outcome-unknown",
	);
	console.log("PASS approved-write-s2b-resume-outcome-unknown-never-retried");

	// A response that cannot be projected after dispatch is outcome-unknown, not
	// a clean failure: the upstream change may have committed.
	const refusing = approvedWrite(store, claimSeam, {
		...connection,
		finalize: () => {
			throw new Error("invalid_response");
		},
	});
	const projected = await refusing.request(
		s2bCredential.raw,
		crypto.randomUUID(),
		"",
		argsFor("projection-note"),
	);
	await accept(projected.id);
	const sendsBeforeProjection = sends;
	assert.equal(
		(await refusing.outcomeOf(s2bCredential.raw, projected.id)).status,
		"outcome-unknown",
	);
	assert.equal(sends, sendsBeforeProjection + 1);
	assert.equal(await state(projected.id), "outcome_unknown");
	const projectedRow = await detail(projected.id);
	assert.equal(
		(await runState(projectedRow.dispatch_run_id)).outcome,
		"interrupted",
	);
	console.log(
		"PASS approved-write-s2b-post-dispatch-projection-failure-is-outcome-unknown",
	);

	// report() 409 after recovery already classified the row still settles the run.
	const recovered = await startS2b("recovered-note");
	await accept(recovered.id);
	const holdBody = '{"note":"recovered-note"}';
	heldSinkBodies.add(holdBody);
	const landed = waitForSinkBody(holdBody);
	const slow = write.outcomeOf(s2bCredential.raw, recovered.id);
	await landed;
	const recoveredRunId = String((await detail(recovered.id)).dispatch_run_id);
	await owner`UPDATE gw_tool_approval SET claimed_at=clock_timestamp()-interval '10 minutes' WHERE id=${recovered.id}`;
	await approvals.recover();
	assert.equal(await state(recovered.id), "outcome_unknown");
	releaseSinkBody(holdBody);
	assert.equal((await slow).status, "outcome-unknown");
	assert.equal(
		(await runState(recoveredRunId)).outcome,
		"interrupted",
		"the late report threw not_reportable; the run is still settled",
	);
	console.log(
		"PASS approved-write-s2b-report-409-after-recovery-still-settles-the-run",
	);

	await owner`UPDATE gw_tool_approval SET state='cancelled' WHERE state IN ('pending','approved')`;
	// Caller disconnect before the claim stops the wait and dispatches nothing;
	// after the claim commits it cannot abort the upstream fetch.
	const before = await startS2b("abort-before-note");
	await accept(before.id);
	const early = new AbortController();
	early.abort();
	const sendsBeforeAbort = sends;
	await assert.rejects(
		write.dispatch(s2bCredential.raw, before.id, { signal: early.signal }),
	);
	assert.equal(sends, sendsBeforeAbort);
	assert.equal(await state(before.id), "approved", "nothing was claimed");
	const after = await startS2b("abort-after-note");
	await accept(after.id);
	const late = new AbortController();
	const afterBody = '{"note":"abort-after-note"}';
	heldSinkBodies.add(afterBody);
	const reached = waitForSinkBody(afterBody);
	const inFlight = write.outcomeOf(s2bCredential.raw, after.id, {
		signal: late.signal,
	});
	await reached;
	late.abort();
	await new Promise((resolve) => setTimeout(resolve, 150));
	releaseSinkBody(afterBody);
	assert.equal(
		(await inFlight).status,
		"completed",
		"a disconnect after the claim cannot abort the dispatch",
	);
	assert.equal(await state(after.id), "succeeded");
	console.log("PASS approved-write-s2b-caller-abort-ends-at-claim-commit");

	await owner`UPDATE gw_tool_approval SET state='cancelled' WHERE state IN ('pending','approved')`;
	// Dispatch admission refused: the whole claim rolls back, the row stays approved.
	const capped = await startS2b("capacity-note");
	await accept(capped.id);
	const hold = await store.authorize(
		s2bCredential.raw,
		org,
		scope,
		crypto.randomUUID(),
		"",
	);
	await owner`UPDATE gw_run SET terminal_choice='completed' WHERE id=${String(hold.runId)}`;
	const sendsBeforeBacklog = sends;
	await assert.rejects(write.outcomeOf(s2bCredential.raw, capped.id), {
		reason: "terminal_backlog",
	});
	assert.equal(await state(capped.id), "approved");
	assert.equal((await detail(capped.id)).dispatch_run_id, null);
	assert.equal(sends, sendsBeforeBacklog);
	await store.finish(String(hold.runId), "completed");
	assert.equal(
		(await write.outcomeOf(s2bCredential.raw, capped.id)).status,
		"completed",
	);
	console.log(
		"PASS approved-write-s2b-dispatch-admission-refusal-rolls-the-claim-back",
	);

	await owner`UPDATE gw_tool_approval SET state='cancelled' WHERE state IN ('pending','approved')`;
	// Canonical digest: object key order and query order never change it.
	const reordered = await Promise.all([
		write.request(s2bCredential.raw, crypto.randomUUID(), "", {
			body: { note: "digest-note" },
		}),
		write.request(s2bCredential.raw, crypto.randomUUID(), "", {
			body: { note: "digest-note" },
		}),
		write.request(s2bCredential.raw, crypto.randomUUID(), "", {
			body: { note: "digest-other" },
		}),
	]);
	const digests = await Promise.all(
		reordered.map(
			async (r) =>
				(
					await owner`SELECT request_digest FROM gw_tool_approval WHERE id=${r.id}`
				)[0].request_digest,
		),
	);
	assert.equal(digests[0], digests[1], "same request, same digest");
	assert.notEqual(digests[0], digests[2], "different body, different digest");
	console.log(
		"PASS approved-write-s2b-request-digest-stable-for-the-same-request",
	);
} finally {
	sink.stop(true);
	await sql.end();
	await owner.end();
}
