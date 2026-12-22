import assert from "node:assert/strict";
import { Effect, Metric } from "effect";
import postgres from "postgres";
import { AuditExportError, auditExporter } from "./audit";
import { gatewaySchema, gatewayStore } from "./store";

// Disposable PostgreSQL and local OTLP only. Acceptance is not Maple persistence.
const ownerDsn = process.env.SPIKE_OWNER_DSN;
if (typeof ownerDsn !== "string" || !ownerDsn)
	throw new Error("SPIKE_OWNER_DSN required");
const owner = postgres(ownerDsn, {
	max: 3,
	onnotice: () => {},
});
await owner.unsafe(gatewaySchema);
await owner`CREATE ROLE gateway_runtime LOGIN PASSWORD 'disposable-only'`;
await owner`GRANT USAGE ON SCHEMA public TO gateway_runtime`;
await owner`GRANT SELECT,INSERT,UPDATE ON gw_principal,gw_credential,gw_delegation,gw_run,gw_audit_state TO gateway_runtime`;
await owner`GRANT SELECT ON gw_installation TO gateway_runtime`;
await owner`GRANT SELECT,INSERT ON gw_audit TO gateway_runtime`;
const runtimeDsn = process.env.SPIKE_RUNTIME_DSN;
if (typeof runtimeDsn !== "string" || !runtimeDsn)
	throw new Error("SPIKE_RUNTIME_DSN required");
const sql = postgres(runtimeDsn, {
	max: 3,
	onnotice: () => {},
});
const store = gatewayStore(sql);
const batches: unknown[] = [];
let mode:
	| "ok"
	| "checkpoint"
	| "timeout"
	| "status"
	| "endless"
	| "malformed"
	| "partial" = "ok";
let reply: unknown = {};
let statusCode = 503;
let statusBody: string | null = "unavailable";
let statusLocation: string | undefined;
const sink = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(request) {
		batches.push(await request.json());
		if (mode === "checkpoint")
			await owner`REVOKE UPDATE ON gw_audit_state FROM gateway_runtime`;
		if (mode === "timeout") await Bun.sleep(3300);
		if (mode === "status")
			return new Response(statusBody, {
				status: statusCode,
				headers: statusLocation ? { location: statusLocation } : {},
			});
		// An error body that never ends: only a bounded head can be read.
		if (mode === "endless")
			return new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("x".repeat(16384)));
					},
				}),
				{ status: 400 },
			);
		if (mode === "malformed") return new Response("not-json");
		if (mode === "partial" && typeof reply === "string")
			return new Response(reply);
		return Response.json(mode === "partial" ? reply : {});
	},
});
const endpoint = `http://127.0.0.1:${sink.port}`;
// Every loud permanent-rejection line the exporter emits, in order.
const alarms: string[] = [];
const exporter = (at = endpoint) =>
	auditExporter(sql, at, (line) => alarms.push(line));
// Read by name: the shipped counter is the one series with this name.
const rejectedCount = () =>
	Effect.runSync(
		Metric.value(
			Metric.counter("stellarc_gateway_audit_export_rejected_total"),
		),
	).count;
const cursor = async () =>
	(await owner`SELECT delivered::text FROM gw_audit_state WHERE org='alpha'`)[0]
		.delivered;
const checks: string[] = [];
const pass = (name: string) => {
	checks.push(name);
	console.log(`PASS ${name}`);
};
try {
	await store.bootstrap("human", "approved-sub", "alpha");
	const agent = await store.createAgent("human", ["mcp:status"]);
	const credential = await store.issue("human", agent);
	for (const invalid of [
		null,
		[],
		1,
		{ unknown: true },
		{ partialSuccess: null },
		{ partialSuccess: [] },
		{ partialSuccess: 1 },
		{ partialSuccess: { unknown: true } },
		{ partialSuccess: { rejectedLogRecords: 1 } },
		{ partialSuccess: { errorMessage: "rejected" } },
	]) {
		mode = "partial";
		reply = invalid;
		await assert.rejects(exporter().exportOnce());
		assert.equal(await cursor(), "0");
	}
	for (const failure of ["status", "malformed"] as const) {
		mode = failure;
		await assert.rejects(exporter().exportOnce());
		assert.equal(await cursor(), "0");
	}
	pass("invalid-otlp-ack-retains-cursor");
	// Classification. Retryable (network, 408, 429, 5xx; timeout below): the
	// error names the HTTP status and the head of the body, nothing is counted
	// or alarmed. Permanent (3xx, any other 4xx, a malformed or rejecting OTLP
	// reply): the same error plus one counter increment and exactly one loud
	// line naming the org and the batch's first seq. Nothing is skipped or
	// quarantined in either case: the cursor never moves.
	const [pending] =
		await owner`SELECT min(a.seq)::text AS seq FROM gw_audit a JOIN gw_audit_state s ON s.org=a.org WHERE a.org='alpha' AND a.seq>s.delivered`;
	const firstSeq = pending.seq;
	assert.ok(firstSeq, "fixture has a pending alpha batch");
	const classify = async (
		name: string,
		permanent: boolean,
		run: () => Promise<unknown>,
		check: (error: Error) => void = () => {},
	) => {
		const counted = rejectedCount();
		const alarmed = alarms.length;
		await assert.rejects(
			run(),
			(error: Error) => {
				assert.ok(error instanceof AuditExportError, `${name}: export error`);
				assert.equal(error.retryable, !permanent, `${name}: retryable flag`);
				check(error);
				return true;
			},
			`${name}: export error`,
		);
		assert.equal(await cursor(), "0", `${name}: delivered must not advance`);
		assert.equal(
			rejectedCount() - counted,
			permanent ? 1 : 0,
			`${name}: ${permanent ? "permanent rejection counted once" : "retryable failure not counted"}`,
		);
		assert.equal(
			alarms.length - alarmed,
			permanent ? 1 : 0,
			`${name}: ${permanent ? "exactly one loud line" : "no loud line"}`,
		);
		if (permanent) {
			const line = alarms.at(-1) ?? "";
			assert.ok(line.includes("org=alpha"), `${name}: loud line names the org`);
			assert.ok(
				line.includes(`first_seq=${firstSeq} `),
				`${name}: loud line names the batch's first seq`,
			);
		}
	};
	// First, while the batch is still pending: a retryable status whose body
	// looks like a valid acknowledgement must still hold the cursor.
	mode = "status";
	statusCode = 503;
	statusBody = "{}";
	await classify(
		"HTTP 503 with an ack-shaped body",
		false,
		exporter().exportOnce,
	);
	for (const [status, permanent] of [
		[408, false],
		[429, false],
		[500, false],
		[503, false],
		[400, true],
		[401, true],
		[404, true],
		[413, true],
	] as const) {
		mode = "status";
		statusCode = status;
		const body = `${status} page not found ${"x".repeat(300)}`;
		statusBody = body;
		await classify(`HTTP ${status}`, permanent, exporter().exportOnce, (e) => {
			assert.ok(
				e.message.includes(`HTTP ${status}`),
				`HTTP ${status}: export error carries the status`,
			);
			assert.ok(
				e.message.includes(body.slice(0, 200)),
				`HTTP ${status}: export error carries the body head`,
			);
			assert.ok(
				!e.message.includes(body),
				`HTTP ${status}: body in the error is bounded`,
			);
		});
	}
	// Every 3xx is permanent (the collector endpoint is misconfigured), with
	// or without a Location, and the error names the status. A redirect is
	// never followed: the sink sees exactly the one POST.
	for (const [status, location] of [
		[300, undefined],
		[302, undefined],
		[304, undefined],
		[302, `${endpoint}/v1/logs-moved`],
		[307, `${endpoint}/v1/logs-moved`],
	] as const) {
		const name = `HTTP ${status}${location ? " with Location" : ""}`;
		mode = "status";
		statusCode = status;
		statusLocation = location;
		statusBody = status === 304 ? null : `${status} moved`;
		const posted = batches.length;
		await classify(name, true, exporter().exportOnce, (e) =>
			assert.ok(
				e.message.includes(`HTTP ${status}`),
				`${name}: export error carries the status: ${e.message}`,
			),
		);
		assert.equal(batches.length - posted, 1, `${name}: redirect not followed`);
	}
	statusLocation = undefined;
	// Only a bounded head of the body is read: an error body that never ends
	// is still classified by its status, long before the request timeout.
	mode = "endless";
	await classify(
		"HTTP 400 with an endless body",
		true,
		exporter().exportOnce,
		(e) =>
			assert.ok(
				e.message.includes("HTTP 400"),
				`endless body: export error carries the status: ${e.message}`,
			),
	);
	// The head is at most 200 UTF-8 bytes, cut on a code-point boundary:
	// 1 + 66 x 3 = 199 bytes; a 67th "€" would need 202.
	mode = "status";
	statusCode = 400;
	statusBody = `a${"€".repeat(100)}`;
	await classify(
		"HTTP 400 with a multibyte body",
		true,
		exporter().exportOnce,
		(e) =>
			assert.ok(
				e.message.endsWith(`HTTP 400: a${"€".repeat(66)}`),
				`multibyte body: head is 200 UTF-8 bytes on a code point: ${e.message}`,
			),
	);
	await classify(
		"network error",
		false,
		exporter("http://127.0.0.1:1").exportOnce,
	);
	mode = "malformed";
	await classify("malformed OTLP reply", true, exporter().exportOnce);
	mode = "partial";
	reply = { partialSuccess: { rejectedLogRecords: 1 } };
	await classify("rejected log records", true, exporter().exportOnce);
	// A valid acknowledgement, only too large.
	reply = `{}${" ".repeat(9000)}`;
	await classify("oversized OTLP reply", true, exporter().exportOnce);
	pass("export-failures-classified-retryable-or-permanent-cursor-held");
	mode = "timeout";
	await classify("timeout", false, exporter().exportOnce);
	const uncertain = batches.at(-1);
	mode = "ok";
	assert.equal(await exporter().exportOnce(), 3);
	assert.deepEqual(batches.at(-1), uncertain);
	assert.equal(await cursor(), "3");
	pass("timeout-after-acceptance-stable-replay");
	await store.authorize(
		credential.raw,
		"alpha",
		"mcp:status",
		"checkpoint",
		"",
	);
	mode = "checkpoint";
	await assert.rejects(exporter().exportOnce());
	assert.equal(await cursor(), "3");
	const checkpoint = batches.at(-1);
	await owner`GRANT UPDATE ON gw_audit_state TO gateway_runtime`;
	mode = "ok";
	assert.equal(await exporter().exportOnce(), 1);
	assert.deepEqual(batches.at(-1), checkpoint);
	assert.equal(await cursor(), "4");
	assert.equal(await exporter().exportOnce(), 0);
	pass("accepted-before-checkpoint-failure-replays-on-fresh-exporter");
	// Artificial counter positioning tests capacity decisions, not a full load.
	await owner`UPDATE gw_audit_state SET seq=1004 WHERE org='alpha'`;
	const count = async () =>
		(await owner`SELECT count(*)::int AS n FROM gw_credential`)[0].n;
	const before = await count();
	await assert.rejects(store.issue("human", agent));
	assert.equal(await count(), before);
	assert.equal(
		(await owner`SELECT gap FROM gw_audit_state WHERE org='system'`)[0].gap,
		true,
	);
	await store.revoke("human", credential.id);
	assert.equal(
		(
			await owner`SELECT revoked FROM gw_credential WHERE id=${credential.id}`
		)[0].revoked,
		true,
	);
	pass("normal-backlog-fails-closed-with-persisted-gap-and-revoke-reserve");
	const retained = await store.transaction(async (tx) => {
		const id = crypto.randomUUID();
		await tx`INSERT INTO gw_credential(id,principal,digest,expires_at) VALUES (${id},${agent},${crypto.randomUUID()},clock_timestamp()+interval '1 hour')`;
		return id;
	});
	await owner`UPDATE gw_audit_state SET seq=delivered+1100 WHERE org='alpha'`;
	await assert.rejects(store.revoke("human", retained));
	assert.equal(
		(await owner`SELECT revoked FROM gw_credential WHERE id=${retained}`)[0]
			.revoked,
		false,
	);
	pass("emergency-exhaustion-rolls-back-revocation");
	assert.ok(!JSON.stringify(batches).includes(credential.raw));
	console.log(
		JSON.stringify({
			checks,
			realOidc: false,
			maplePersistence: false,
			capacityEvidence: "ARTIFICIAL COUNTER POSITIONING",
		}),
	);
} finally {
	sink.stop(true);
	await sql.end();
	await owner.end();
}
