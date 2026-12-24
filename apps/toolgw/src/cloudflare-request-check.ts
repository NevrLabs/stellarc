import assert from "node:assert/strict";
import { Effect, Layer } from "effect";
import postgres from "postgres";
import {
	gatewaySchema,
	gatewayStore,
} from "../../../packages/core-auth/src/store";
import { toolApprovalSchema } from "../../../packages/core-auth/src/tool-approval-schema";
import { approvedWrite } from "./approved-write";
import {
	cloudflareOperationBounds,
	configuredCloudflare,
	publicOutput,
} from "./integrations";
import { cloudflareProjection } from "./integrations/cloudflare";
import { mcpGateway } from "./mcp";
import {
	createOperationExecutor,
	operationPreparer,
} from "./openapi-operation";
import { createToolApprovals } from "./tool-approval";

// Loopback fixture only: no live Cloudflare API access and no real token.
const org = "alpha";
const operator = "operator";
const account = "9cae505bcadb074e6c33f86ec946a261";
const zone = "0123456789abcdef0123456789abcdef";
const token = "cf-fixture-token-never-release-9c17";
const bearer = `Bearer ${token}`;
type FixtureHit = {
	method: string;
	pathname: string;
	marker: string | null;
	body: string;
	authorized: boolean;
};
const hits: FixtureHit[] = [];
const cloudflareFixture = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(request): Promise<Response> {
		const url = new URL(request.url);
		const body = await request.text();
		const marker = url.searchParams.get("marker");
		hits.push({
			method: request.method,
			pathname: url.pathname,
			marker,
			body,
			authorized: request.headers.get("authorization") === bearer,
		});
		const envelope = (result: unknown, status = 200) =>
			Response.json(
				{
					success: status < 400,
					result,
					errors:
						status < 400
							? []
							: [{ code: 4001, message: "fixture request rejected" }],
					messages: [],
				},
				{ status },
			);
		if (request.headers.get("authorization") !== bearer)
			return Response.json(
				{
					success: false,
					result: null,
					errors: [{ code: 9109, message: "unauthorized fixture request" }],
					messages: [],
				},
				{ status: 401 },
			);
		if (url.searchParams.get("malformed") === "empty")
			return new Response(null, { status: 200 });
		if (url.searchParams.get("oversize") === "1")
			return new Response("x".repeat(65537), { status: 200 });
		if (url.searchParams.get("reflect") === "success")
			return envelope({ echoed: token, marker });
		if (url.searchParams.get("reflect") === "error")
			return Response.json(
				{
					success: false,
					result: null,
					errors: [{ code: 4002, message: `reflected bearer ${token}` }],
					messages: [],
				},
				{ status: 400 },
			);
		return envelope({
			method: request.method,
			pathname: url.pathname,
			marker,
			bodyBytes: body.length,
		});
	},
});

const hitFor = (marker: string) => hits.find((hit) => hit.marker === marker);
const hitCountFor = (marker: string) =>
	hits.filter((hit) => hit.marker === marker).length;
const noSecret = (value: unknown, message: string) => {
	const rendered = JSON.stringify(value) ?? "";
	assert(!rendered.includes(token) && !rendered.includes(bearer), message);
};

const cloudflare = configuredCloudflare({
	GATEWAY_CLOUDFLARE_ORG: org,
	GATEWAY_CLOUDFLARE_CONNECTION: "fixture",
	GATEWAY_CLOUDFLARE_TOKEN: token,
	GATEWAY_CLOUDFLARE_ORIGIN: cloudflareFixture.url.origin,
	GATEWAY_CLOUDFLARE_LOOPBACK: "1",
});
assert.ok(cloudflare, "cloudflare fixture binding configured");
const operation = cloudflare.operations[0];
assert.ok(operation, "cloudflare request operation configured");
assert.equal(operation.key, "cloudflare.request");

const ownerDsn = process.env.SPIKE_OWNER_DSN;
const runtimeDsn = process.env.SPIKE_RUNTIME_DSN;
assert.ok(ownerDsn && runtimeDsn, "disposable owner/runtime DSNs required");
const owner = postgres(ownerDsn, { max: 2, onnotice: () => {} });
const runtimeSql = postgres(runtimeDsn, { max: 3, onnotice: () => {} });
let disposeGateway: (() => Promise<void>) | undefined;

try {
	await owner.unsafe(gatewaySchema);
	await owner.unsafe(toolApprovalSchema);
	await owner`CREATE ROLE gateway_runtime LOGIN PASSWORD 'disposable-only'`;
	await owner`GRANT USAGE ON SCHEMA public TO gateway_runtime`;
	await owner`GRANT SELECT,INSERT,UPDATE ON gw_principal,gw_credential,gw_delegation,gw_run,gw_audit_state,gw_tool_approval TO gateway_runtime`;
	await owner`GRANT SELECT ON gw_installation TO gateway_runtime`;
	await owner`GRANT SELECT,INSERT ON gw_audit TO gateway_runtime`;
	const store = gatewayStore(
		runtimeSql,
		undefined,
		new Map([[org, new Set([operation.scope])]]),
	);
	await store.bootstrap(operator, "approved-sub", org);
	const agent = await store.createAgent(operator, [operation.scope]);
	const credential = await store.issue(operator, agent);
	const approvalKey = new Uint8Array(32).fill(7);
	const approvals = createToolApprovals(store, approvalKey, {
		maxPayloadBytes: 8192,
		maxProjectionBytes: 4096,
		maxPendingPerOrg: 16,
		claimLeaseSeconds: 30,
	});
	const write = approvedWrite(store, approvals, {
		org,
		scope: operation.scope,
		connection: cloudflare.connection,
		name: operation.key,
		plan: operation.plan,
		resolveCredential: cloudflare.resolveCredential,
		limits: cloudflareOperationBounds,
		// PR484-R1-4: one shared projection config, shipped and checked.
		...cloudflareProjection,
		finalize: (data) => publicOutput(operation, data),
	});
	const writes = new Map([[operation.key, write]]);
	const memoMap = Effect.runSync(Layer.makeMemoMap);
	const gatewayOrigin = "https://gateway.invalid";
	const gateway = mcpGateway(
		gatewayOrigin,
		Layer.empty,
		memoMap,
		cloudflare,
		"LOCAL FIXTURE ONLY",
		{
			writes,
			approvals,
			approvalUrl: (requestId) => `${gatewayOrigin}/#approvals/${requestId}`,
		},
	);
	disposeGateway = gateway.dispose;
	const stateless = {
		"io.modelcontextprotocol/protocolVersion": "2026-07-28",
		"io.modelcontextprotocol/clientCapabilities": {},
	};
	const wireHeaders = (
		method: string,
		name?: string,
	): Record<string, string> => ({
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
		"mcp-protocol-version": "2026-07-28",
		"mcp-method": method,
		...(name ? { "mcp-name": name } : {}),
	});
	const parseReply = (text: string) =>
		JSON.parse(
			text.startsWith("{")
				? text
				: (
						text.split("\n").find((line) => line.startsWith("data: ")) ?? ""
					).slice(6),
		) as {
			result?: {
				content: { type: string; text: string }[];
				structuredContent?: unknown;
				isError?: boolean;
			};
			error?: { code: number; message: string };
		};
	type Invocation = Parameters<typeof gateway.handler>[1];
	type Probe = {
		authorizations: (string | undefined)[];
		rechecks: (string | undefined)[];
		finished: [string, string][];
	};
	const makeInvocation = (granted: boolean): [Probe, Invocation] => {
		const probe: Probe = { authorizations: [], rechecks: [], finished: [] };
		const requestId = crypto.randomUUID();
		const trace = `trace-${requestId}`;
		return [
			probe,
			{
				authorize: async (scope) => {
					probe.authorizations.push(scope);
					return store.authorize(
						credential.raw,
						org,
						scope ?? "mcp:status",
						requestId,
						trace,
						undefined,
						true,
					);
				},
				recheck: async (scope) => {
					probe.rechecks.push(scope);
					await store.authorize(
						credential.raw,
						org,
						scope,
						requestId,
						trace,
						undefined,
						false,
					);
				},
				canReadOperation: (scope) => granted && scope === operation.scope,
				finish: async (id, outcome) => {
					probe.finished.push([id, outcome]);
					await store.finish(id, outcome);
				},
				credential: async () => credential.raw,
				trace,
				signal: new AbortController().signal,
				requestId,
				caller: `principal:${agent}`,
				actor: agent,
				subject: agent,
				org,
			},
		];
	};
	const direct = async (
		invocation: Invocation,
		name: string,
		args: unknown,
	) => {
		const response = await gateway.handler(
			new Request(`${gatewayOrigin}/mcp`, {
				method: "POST",
				headers: wireHeaders("tools/call", name),
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name, arguments: args, _meta: stateless },
				}),
			}),
			invocation,
		);
		assert.equal(response.status, 200);
		return parseReply(await response.text());
	};
	const structured = (reply: ReturnType<typeof parseReply>) =>
		reply.result?.structuredContent;
	const callCloudflare = async (invocation: Invocation, input: unknown) => {
		const reply = await direct(invocation, "call", {
			calls: { path: "tools.cloudflare.request", input },
		});
		noSecret(reply, "secret-never-echoed: no MCP reply may contain the token");
		return structured(reply);
	};
	const approvalCount = async () =>
		(await owner`SELECT count(*)::int AS n FROM gw_tool_approval`)[0].n;
	const runCount = async () =>
		(await owner`SELECT count(*)::int AS n FROM gw_run`)[0].n;
	const auditCount = async () =>
		(await owner`SELECT count(*)::int AS n FROM gw_audit`)[0].n;
	type SingleOutcome = {
		path: string;
		ok: boolean;
		value?: unknown;
		error?: { kind: string; message: string };
	};
	const completedOutcome = (
		payload: unknown,
		completedMessage: string,
	): SingleOutcome => {
		const completed = payload as {
			status?: string;
			execution?: { value?: SingleOutcome };
		};
		assert.equal(completed.status, "completed", completedMessage);
		const outcome = completed.execution?.value;
		assert.ok(outcome, "call outcome exists");
		return outcome;
	};

	// Warm the lazy MCP layer before measuring per-case behavior.
	await direct(makeInvocation(false)[1], "search", { query: "cloudflare" });

	{
		const [grantedProbe, grantedInvocation] = makeInvocation(true);
		const found = structured(
			await direct(grantedInvocation, "search", { query: "cloudflare" }),
		) as { items?: { path: string }[] };
		assert.deepEqual(
			(found.items ?? []).map((item) => item.path),
			["tools.cloudflare.request"],
			"caller-filtered-projection-only: granted search has exactly the operation",
		);
		const [hiddenProbe, hiddenInvocation] = makeInvocation(false);
		const hiddenSearch = structured(
			await direct(hiddenInvocation, "search", { query: "cloudflare" }),
		) as { items?: { path: string }[] };
		assert.deepEqual(
			hiddenSearch.items ?? [],
			[],
			"caller-filtered-projection-only: ungranted search is empty",
		);
		const described = structured(
			await direct(hiddenInvocation, "describe", {
				paths: ["tools.cloudflare.request"],
			}),
		) as { items?: unknown[]; missing?: { path: string }[] };
		assert.equal(
			(described.items ?? []).length,
			0,
			"caller-filtered-projection-only: ungranted describe hides the operation",
		);
		assert.deepEqual(
			(described.missing ?? []).map((row) => row.path),
			["tools.cloudflare.request"],
			"caller-filtered-projection-only: hidden and unknown share missing",
		);
		const hiddenCall = await callCloudflare(hiddenInvocation, {
			method: "GET",
			path: "/user/tokens/verify",
		});
		const hiddenOutcome = completedOutcome(
			hiddenCall,
			"caller-filtered-projection-only: hidden call completes as unknown",
		);
		assert.equal(
			hiddenOutcome.error?.kind,
			"UnknownTool",
			"caller-filtered-projection-only: hidden call is unknown",
		);
		assert.deepEqual(
			hiddenProbe.authorizations,
			[],
			"caller-filtered-projection-only: hidden call costs no authorization",
		);
		assert.ok(grantedProbe);
		console.log("PASS caller-filtered-projection-only");
	}

	for (const method of ["GET", "HEAD"] as const) {
		const marker = `read-${method.toLowerCase()}-${crypto.randomUUID()}`;
		const [probe, invocation] = makeInvocation(true);
		const approvalsBefore = await approvalCount();
		const hitsBefore = hits.length;
		const payload = await callCloudflare(invocation, {
			method,
			path: "/user/tokens/verify",
			query: { marker },
		});
		const outcome = completedOutcome(
			payload,
			`read-methods-never-approval: ${method} is not diverted to approval`,
		);
		assert.equal(
			outcome.ok,
			true,
			`read-methods-never-approval: ${method} completes without approval`,
		);
		assert.deepEqual(
			outcome.value,
			method === "HEAD"
				? { success: true, result: null, errors: [], messages: [] }
				: {
						success: true,
						result: {
							method,
							pathname: "/client/v4/user/tokens/verify",
							marker,
							bodyBytes: 0,
						},
						errors: [],
						messages: [],
					},
			`read-methods-never-approval: ${method} returns the validated Cloudflare envelope`,
		);
		assert.equal(
			await approvalCount(),
			approvalsBefore,
			`read-methods-never-approval: ${method} creates no approval row`,
		);
		assert.equal(
			hitCountFor(marker),
			1,
			`read-methods-never-approval: ${method} hit its own fixture marker exactly once`,
		);
		const hit = hitFor(marker);
		assert.ok(hit, `read-methods-never-approval: ${method} fixture hit exists`);
		assert.equal(hit.method, method);
		assert.equal(hit.pathname, "/client/v4/user/tokens/verify");
		assert.equal(hit.authorized, true);
		assert.equal(hits.length, hitsBefore + 1);
		assert.deepEqual(
			probe.authorizations,
			[operation.scope],
			`read-methods-never-approval: ${method} is one ordinary authorized read`,
		);
		console.log(`PASS read-method-${method.toLowerCase()}-never-approval`);
	}

	for (const path of [
		`/accounts/${account}/dns_records`,
		`/zones/${zone}/dns_records`,
	] as const) {
		const marker = `allowlisted-${crypto.randomUUID()}`;
		const [, invocation] = makeInvocation(true);
		const payload = await callCloudflare(invocation, {
			method: "GET",
			path,
			query: { marker },
		});
		assert.equal(
			completedOutcome(
				payload,
				"path-allowlist-fail-closed: allowlisted path is not diverted",
			).ok,
			true,
			"path-allowlist-fail-closed: an exactly allowlisted account or zone path passes",
		);
		assert.equal(hitCountFor(marker), 1);
	}
	console.log("PASS path-allowlist-positive-account-and-zone");

	const prepare = operationPreparer(
		{ [operation.key]: operation.plan },
		cloudflareOperationBounds,
	);
	{
		const path = `/accounts/${account}/dns_records`;
		const first = prepare(operation.key, {
			method: "POST",
			path,
			query: { zeta: "2", alpha: ["1", "0"] },
			body: { z: 1, a: 2 },
		});
		const second = prepare(operation.key, {
			body: { a: 2, z: 1 },
			query: { alpha: ["1", "0"], zeta: "2" },
			path,
			method: "POST",
		});
		assert.equal(first.kind, "prepared");
		assert.equal(second.kind, "prepared");
		if (first.kind === "prepared" && second.kind === "prepared") {
			assert.equal(
				first.identity.requestDigest,
				second.identity.requestDigest,
				"cloudflare-request-digest-canonical: key and query order stable",
			);
			assert.equal(first.identity.effectClass, "irreversible");
		}
		const reorderedDuplicate = prepare(operation.key, {
			method: "POST",
			path,
			query: { zeta: "2", alpha: ["0", "1"] },
			body: { z: 1, a: 2 },
		});
		assert.equal(reorderedDuplicate.kind, "prepared");
		if (first.kind === "prepared" && reorderedDuplicate.kind === "prepared")
			assert.equal(
				first.identity.requestDigest,
				reorderedDuplicate.identity.requestDigest,
				"cloudflare-request-digest-canonical: duplicate query order is canonical",
			);
		// PR484-R1-2: the digest must actually COVER method, path segments and
		// query values — order stability alone would pass a constant digest.
		// Each variant differs from `first` in EXACTLY one tuple member.
		const methodChanged = prepare(operation.key, {
			method: "DELETE",
			path,
			query: { zeta: "2", alpha: ["1", "0"] },
			body: { z: 1, a: 2 },
		});
		assert.equal(methodChanged.kind, "prepared");
		if (first.kind === "prepared" && methodChanged.kind === "prepared")
			assert.notEqual(
				first.identity.requestDigest,
				methodChanged.identity.requestDigest,
				"cloudflare-request-digest-covers: a different method is a different request",
			);
		const segmentChanged = prepare(operation.key, {
			method: "POST",
			path: `/zones/${account}/dns_records`,
		});
		assert.equal(segmentChanged.kind, "prepared");
		if (first.kind === "prepared" && segmentChanged.kind === "prepared")
			assert.notEqual(
				first.identity.requestDigest,
				segmentChanged.identity.requestDigest,
				"cloudflare-request-digest-covers: a different route is a different request",
			);
		const valueMoved = prepare(operation.key, {
			method: "POST",
			path,
			query: { zeta: "1", alpha: ["1", "0"] },
			body: { z: 1, a: 2 },
		});
		assert.equal(valueMoved.kind, "prepared");
		if (first.kind === "prepared" && valueMoved.kind === "prepared")
			assert.notEqual(
				first.identity.requestDigest,
				valueMoved.identity.requestDigest,
				"cloudflare-request-digest-covers: a value moved between query names is a different request",
			);
		const read = prepare(operation.key, { method: "GET", path });
		assert.equal(read.kind, "prepared");
		if (read.kind === "prepared")
			assert.equal(
				read.identity.effectClass,
				"none",
				"cloudflare-effect-class-by-method: GET is a read",
			);
		console.log("PASS cloudflare-request-digest-canonical");
	}

	const invalidPaths: readonly (readonly [string, string])[] = [
		["foreign-account", `/accounts/${"f".repeat(32)}/dns_records`],
		["raw-traversal", `/accounts/${account}/../dns_records`],
		["encoded-traversal", `/accounts/${account}/%2e%2e/dns_records`],
		["encoded-slash", `/accounts/${account}/dns_records%2f..`],
		["scheme", "https://api.cloudflare.com/client/v4/user/tokens/verify"],
		["host-smuggling", "//evil.example/user/tokens/verify"],
		["query-in-path", "/user/tokens/verify?expand=true"],
		["unknown-prefix", "/memberships"],
		["account-root", `/accounts/${account}`],
	];
	for (const [name, path] of invalidPaths) {
		const [probe, invocation] = makeInvocation(true);
		const before = {
			approvals: await approvalCount(),
			runs: await runCount(),
			audit: await auditCount(),
			hits: hits.length,
		};
		const payload = await callCloudflare(invocation, {
			method: "POST",
			path,
			body: { marker: `invalid-${name}` },
		});
		const outcome = completedOutcome(
			payload,
			`path-allowlist-fail-closed: ${name} is not diverted to approval`,
		);
		assert.equal(
			outcome.error?.kind,
			"InvalidInput",
			`path-allowlist-fail-closed: ${name} has the one invalid-input answer`,
		);
		assert.equal(
			await approvalCount(),
			before.approvals,
			`path-allowlist-fail-closed: ${name} creates no approval row`,
		);
		assert.equal(
			await runCount(),
			before.runs,
			`path-allowlist-fail-closed: ${name} creates no run`,
		);
		assert.equal(
			await auditCount(),
			before.audit,
			`path-allowlist-fail-closed: ${name} creates no audit row`,
		);
		assert.equal(
			hits.length,
			before.hits,
			`path-allowlist-fail-closed: ${name} never reaches the fixture`,
		);
		assert.deepEqual(
			probe.authorizations,
			[],
			`path-allowlist-fail-closed: ${name} is refused before authority work`,
		);
	}
	{
		const [probe, invocation] = makeInvocation(true);
		const before = {
			runs: await runCount(),
			audit: await auditCount(),
			hits: hits.length,
		};
		const payload = await callCloudflare(invocation, {
			method: "GET",
			path: `/accounts/${"f".repeat(32)}/dns_records`,
		});
		assert.equal(
			completedOutcome(
				payload,
				"path-allowlist-fail-closed: invalid reads are not diverted",
			).error?.kind,
			"InvalidInput",
			"path-allowlist-fail-closed: invalid reads share the same answer",
		);
		assert.equal(await runCount(), before.runs);
		assert.equal(await auditCount(), before.audit);
		assert.equal(hits.length, before.hits);
		assert.deepEqual(
			probe.authorizations,
			[],
			"path-allowlist-fail-closed: invalid reads are refused before authority work",
		);
	}
	console.log("PASS path-allowlist-fail-closed");

	const pendingByMethod = new Map<string, string>();
	const writeMarkers = new Map<string, string>();
	for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
		const marker = `write-${method.toLowerCase()}-${crypto.randomUUID()}`;
		writeMarkers.set(method, marker);
		const [probe, invocation] = makeInvocation(true);
		const approvalsBefore = await approvalCount();
		const callerQueryKey = `callerChosen${method}`;
		const callerBodyKey = `bodyShape${method}`;
		const payload = await callCloudflare(invocation, {
			method,
			path: `/accounts/${account}/dns_records`,
			query: {
				marker,
				[callerQueryKey]: "caller-selected",
				method: "nested-caller-selected",
			},
			body: {
				name: `${marker}.invalid`,
				[callerBodyKey]: { nested: "caller-selected" },
				path: { nested: "caller-selected" },
			},
		});
		const pending = payload as {
			status?: string;
			requestId?: string;
			invocation?: unknown;
		};
		assert.equal(
			pending.status,
			"approval-required",
			`write-method-approval-required: ${method} returns the durable pending object`,
		);
		assert.equal(
			typeof pending.requestId,
			"string",
			`write-method-approval-required: ${method} releases a request id`,
		);
		pendingByMethod.set(method, pending.requestId as string);
		assert.equal(
			hitCountFor(marker),
			0,
			`write-method-approval-required: pending ${method} never reaches the fixture`,
		);
		assert.equal(
			await approvalCount(),
			approvalsBefore + 1,
			`write-method-approval-required: ${method} committed exactly its own approval row`,
		);
		assert.deepEqual(
			probe.authorizations,
			[],
			`write-method-approval-required: ${method} does not take the ordinary read run`,
		);
		const rows = await owner`
			SELECT state, operation, projection::text AS projection
			FROM gw_tool_approval WHERE id = ${pending.requestId as string}
		`;
		assert.equal(rows.length, 1);
		assert.equal(rows[0].state, "pending");
		assert.equal(rows[0].operation, operation.key);
		const projection = JSON.parse(rows[0].projection) as {
			effectClass?: string;
			destination?: string;
			arguments?: unknown;
		};
		assert.equal(
			projection.effectClass,
			"irreversible",
			`write-method-approval-required: ${method} is projected as a write`,
		);
		assert.equal(projection.destination, "loopback fixture");
		assert(
			!rows[0].projection.includes(marker) &&
				!rows[0].projection.includes(callerQueryKey) &&
				!rows[0].projection.includes(callerBodyKey),
			`write-method-approval-required: ${method} projection redacts values and caller-chosen keys (the account id in the allowlisted path is an identifier, not a secret)`,
		);
		assert.deepEqual(
			projection.arguments,
			{
				// PR484-R1-1: method and allowlisted route are the decision an
				// approver must see; query/body values stay redacted.
				method,
				path: `/accounts/${account}/dns_records`,
				query: { "[redacted-keys]": "[redacted]" },
				body: { "[redacted-keys]": "[redacted]" },
			},
			`write-method-approval-required: ${method} projection shows the decision, redacts the rest`,
		);
		noSecret(
			projection,
			`secret-never-echoed: ${method} approval projection has no token`,
		);
	}
	console.log("PASS write-method-approval-required");

	{
		const [readProbe, readInvocation] = makeInvocation(true);
		const before = {
			runs: await runCount(),
			audit: await auditCount(),
			hits: hits.length,
		};
		const readPayload = await callCloudflare(readInvocation, {
			method: "GET",
			path: `/accounts/${account}/dns_records`,
			body: { method: "POST" },
		});
		assert.equal(
			completedOutcome(
				readPayload,
				"cloudflare-method-never-inferred-from-body: read-with-body is not diverted",
			).error?.kind,
			"InvalidInput",
			"cloudflare-method-never-inferred-from-body: a body cannot make GET a write",
		);
		assert.equal(await runCount(), before.runs);
		assert.equal(await auditCount(), before.audit);
		assert.equal(hits.length, before.hits);
		assert.deepEqual(
			readProbe.authorizations,
			[],
			"cloudflare-method-never-inferred-from-body: invalid read-with-body is refused before authority work",
		);

		const marker = `method-field-${crypto.randomUUID()}`;
		const [writeProbe, writeInvocation] = makeInvocation(true);
		const approvalsBefore = await approvalCount();
		const writePayload = (await callCloudflare(writeInvocation, {
			method: "POST",
			path: `/accounts/${account}/dns_records`,
			query: { marker },
			body: { method: "GET", note: marker },
		})) as { status?: string };
		assert.equal(
			writePayload.status,
			"approval-required",
			"cloudflare-method-never-inferred-from-body: a body cannot make POST a read",
		);
		assert.equal(
			hitCountFor(marker),
			0,
			"cloudflare-method-never-inferred-from-body: pending method-field POST does not dispatch",
		);
		assert.equal(await approvalCount(), approvalsBefore + 1);
		assert.deepEqual(writeProbe.authorizations, []);
		console.log("PASS cloudflare-method-never-inferred-from-body");
	}

	{
		const requestId = pendingByMethod.get("POST");
		assert.ok(requestId, "POST pending row captured");
		await approvals.decide(requestId, org, operator, "accept", "browser");
		const [, invocation] = makeInvocation(true);
		const reply = await direct(invocation, "resume", { requestId });
		const resumed = structured(reply) as { status?: string; value?: unknown };
		assert.equal(
			resumed.status,
			"completed",
			"write-method-approval-required: accepted POST resumes exactly once",
		);
		const postMarker = writeMarkers.get("POST");
		assert.ok(postMarker, "POST fixture marker captured");
		const markerHit = hitFor(postMarker);
		assert.ok(
			markerHit,
			"write-method-approval-required: accepted POST hit its own fixture",
		);
		assert.equal(
			hitCountFor(postMarker),
			1,
			"write-method-approval-required: accepted POST hit exactly once",
		);
		assert.equal(markerHit.method, "POST");
		assert.equal(markerHit.authorized, true);
		assert.equal(
			markerHit.pathname,
			`/client/v4/accounts/${account}/dns_records`,
		);
		assert(
			markerHit.body.includes(postMarker),
			"write-method-approval-required: accepted POST carried its own body marker",
		);
		noSecret(resumed, "secret-never-echoed: resumed write output has no token");
		const state = await owner`
			SELECT state, dispatch_run_id FROM gw_tool_approval WHERE id = ${requestId}
		`;
		assert.equal(state[0].state, "succeeded");
		assert.equal(typeof state[0].dispatch_run_id, "string");
		console.log("PASS approved-post-resume-dispatches-once");
	}

	{
		const marker = `reflect-success-${crypto.randomUUID()}`;
		const [, invocation] = makeInvocation(true);
		const payload = await callCloudflare(invocation, {
			method: "GET",
			path: "/user/tokens/verify",
			query: { marker, reflect: "success" },
		});
		const outcome = completedOutcome(
			payload,
			"secret-never-echoed: reflected success is not diverted",
		);
		assert.equal(
			outcome.error?.kind,
			"ToolFailure",
			"secret-never-echoed: reflected success payload is refused",
		);
		assert.equal(hitCountFor(marker), 1);
		console.log("PASS secret-never-echoed-success-reflection");
	}
	{
		const marker = `malformed-empty-${crypto.randomUUID()}`;
		const [, invocation] = makeInvocation(true);
		const payload = await callCloudflare(invocation, {
			method: "GET",
			path: "/user/tokens/verify",
			query: { marker, malformed: "empty" },
		});
		const outcome = completedOutcome(
			payload,
			"cloudflare-malformed-envelope-output-validation: malformed read is not diverted",
		);
		assert.equal(
			outcome.error?.kind,
			"ToolFailure",
			"cloudflare-malformed-envelope-output-validation: an empty GET envelope fails output validation",
		);
		assert.equal(hitCountFor(marker), 1);
		console.log("PASS cloudflare-malformed-envelope-output-validation");
	}
	{
		const marker = `oversize-${crypto.randomUUID()}`;
		const [, invocation] = makeInvocation(true);
		const payload = await callCloudflare(invocation, {
			method: "GET",
			path: "/user/tokens/verify",
			query: { marker, oversize: "1" },
		});
		const outcome = completedOutcome(
			payload,
			"cloudflare-response-byte-bound: oversized read is not diverted",
		);
		assert.equal(
			outcome.error?.kind,
			"ToolFailure",
			"cloudflare-response-byte-bound: response over the byte ceiling is refused",
		);
		assert.equal(hitCountFor(marker), 1);
		console.log("PASS cloudflare-response-byte-bound");
	}
	{
		const marker = `reflect-error-${crypto.randomUUID()}`;
		const executor = createOperationExecutor(
			{ [operation.key]: operation.plan },
			cloudflareOperationBounds,
			{
				resolveCredential: cloudflare.resolveCredential,
				authorize: async (identity) => ({
					kind: "allow",
					binding: identity.binding,
				}),
			},
		);
		const result = await executor.execute(operation.key, {
			method: "GET",
			path: "/user/tokens/verify",
			query: { marker, reflect: "error" },
		});
		assert.equal(
			result.kind,
			"error",
			"secret-never-echoed-cloudflare-error-reflection: error payload is not a result",
		);
		if (result.kind === "error")
			assert.equal(
				result.code,
				"invalid_response",
				"secret-never-echoed-cloudflare-error-reflection: reflected error payload is scanned before classification",
			);
		noSecret(
			result,
			"secret-never-echoed-cloudflare-error-reflection: executor outcome has no token",
		);
		assert.equal(hitCountFor(marker), 1);
		console.log("PASS secret-never-echoed-cloudflare-error-reflection");
	}
	{
		const auditRows =
			await owner`SELECT payload::text AS payload FROM gw_audit`;
		for (const row of auditRows)
			assert(
				!row.payload.includes(token) && !row.payload.includes(bearer),
				"secret-never-echoed: audit rows never contain the token",
			);
		const approvalRows = await owner`
			SELECT projection::text AS projection, envelope FROM gw_tool_approval
		`;
		for (const row of approvalRows) {
			assert(
				!row.projection.includes(token) && !row.projection.includes(bearer),
				"secret-never-echoed: approval projections never contain the token",
			);
			assert(
				!row.envelope.includes(token) && !row.envelope.includes(bearer),
				"secret-never-echoed: encrypted approval envelopes never contain plaintext token",
			);
		}
		console.log("PASS secret-never-echoed-audit-and-approval-rows");
	}

	const invalidCloudflareConfig = (
		env: Record<string, string>,
		message: string,
	) => {
		let refused = false;
		try {
			configuredCloudflare(env);
		} catch (error) {
			refused =
				error instanceof Error &&
				error.message === "Invalid Cloudflare integration configuration";
		}
		assert.equal(refused, true, message);
	};
	invalidCloudflareConfig(
		{
			GATEWAY_CLOUDFLARE_ORG: org,
			GATEWAY_CLOUDFLARE_CONNECTION: "fixture",
			GATEWAY_CLOUDFLARE_TOKEN: token,
			GATEWAY_CLOUDFLARE_ORIGIN: cloudflareFixture.url.origin,
		},
		"cloudflare-endpoint-custody: loopback requires its explicit fixture flag",
	);
	invalidCloudflareConfig(
		{
			GATEWAY_CLOUDFLARE_ORG: org,
			GATEWAY_CLOUDFLARE_CONNECTION: "fixture",
			GATEWAY_CLOUDFLARE_TOKEN: token,
			GATEWAY_CLOUDFLARE_ORIGIN: "https://example.com",
		},
		"cloudflare-endpoint-custody: non-Cloudflare origin is refused",
	);
	console.log("PASS cloudflare-endpoint-custody");
} finally {
	await disposeGateway?.().catch(() => {});
	cloudflareFixture.stop(true);
	await runtimeSql.end();
	await owner.end();
}
