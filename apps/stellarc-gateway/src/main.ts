import { AsyncLocalStorage } from "node:async_hooks";
import { PgClient } from "@effect/sql-pg";
import {
	type Context,
	Effect,
	Exit,
	Layer,
	ManagedRuntime,
	Metric,
	Redacted,
	Scope,
	Tracer,
} from "effect";
import { SqlClient } from "effect/sql/SqlClient";

import { Pool } from "pg";
import postgres, { type Row } from "postgres";
import { auditExporter } from "../../../packages/core-auth/src/audit";
import { gatewayAuth } from "../../../packages/core-auth/src/auth";
import {
	assertRuntimeDatabase,
	bindIdentity,
} from "../../../packages/core-auth/src/database";
import { ORG_ID } from "../../../packages/core-auth/src/identity";
import {
	assertGatewayIssuer,
	GATEWAY_PREFIX,
} from "../../../packages/core-auth/src/issuer-binding";
import {
	claimedSubject,
	issuerConfig,
	issuerTokens,
} from "../../../packages/core-auth/src/issuer-tokens";
import {
	type AdmissionTransaction,
	Denied,
	gatewayStore,
	type VerifiedIdentity,
} from "../../../packages/core-auth/src/store";
import { SqlTracing } from "../../../packages/db/src/index";
import { TelemetryLive } from "../../../packages/telemetry/src/index";
import { modelShares } from "../../llmgw/src/model-shares";
import {
	type AdapterModelConfig,
	adapterById,
	adapterConnection,
	adapterProviderRoute,
	adapterProviderRoutes,
	bindAdapterRequestCredentials,
	loadModelConfigFile,
	prepareAdapterRequest,
	validateAdapterModelConfig,
} from "../../llmgw/src/provider-adapters";
import {
	modelCatalog,
	type ProviderRoute,
	ProviderRoutingError,
	prepareMessagesCountTokensRequest,
	prepareProviderRequest,
	providerCountTokensResponse,
	providerResponse,
	validateRoutes,
} from "../../llmgw/src/provider-routing";
import { approvedWrite } from "../../toolgw/src/approved-write";
import {
	type ConfiguredIntegration,
	type ConfiguredIntegrationOperation,
	cloudflareOperationBounds,
	configuredCloudflare,
	configuredGmail,
	configuredIntegration,
	configuredVantage,
	configuredWriteFixture,
	gmailOperationBounds,
	publicOutput,
} from "../../toolgw/src/integrations";
import { cloudflareProjection } from "../../toolgw/src/integrations/cloudflare";
import { mcpGateway } from "../../toolgw/src/mcp";
import { createToolApprovals } from "../../toolgw/src/tool-approval";
import { upstreamConnections } from "../../toolgw/src/upstream-connections";

const operationsOf = (
	entry: ConfiguredIntegration,
): ConfiguredIntegrationOperation[] => [...entry.operations];

// ponytail: 30 count_tokens admissions per actor per 60 s is the fixed D1
// ceiling; upgrade path is measured per-org policy/configuration, not a caller knob.
const countTokensAdmission = {
	kind: "call.count",
	limit: 30,
	windowSeconds: 60,
} as const;
// Requests whose client left while the issuer was still being asked. They
// write no audit row (the caller is gone and nothing ran), so they are
// counted here: probing the gateway by disconnecting must stay visible to
// SIEM. Unlabelled, so its cardinality cannot grow.
const issuerRequestAborts = Metric.counter(
	"stellarc_gateway_issuer_request_aborts_total",
);
const maxDateEpochMs = 8_640_000_000_000_000;
const quotaResetIso = (resetAt: number | undefined) => {
	if (
		resetAt === undefined ||
		!Number.isFinite(resetAt) ||
		Math.abs(resetAt) > maxDateEpochMs
	)
		return undefined;
	return new Date(resetAt).toISOString();
};

/** One pass of the shipped maintenance loop: audit export, approval
 * reconciliation and recovery, connection reaping, terminal run recovery.
 * Reaping runs unconditionally — a Gmail-only gateway has no approval host,
 * and a lost-commit refresh must still be reaped there. Each step is caught
 * independently so one failure never skips the rest. */
export type MaintenanceDeps = {
	audit: { exportOnce(): Promise<unknown> };
	approvals?:
		| { reconcile(): Promise<unknown>; recover(): Promise<unknown> }
		| undefined;
	connections?: { reap(): Promise<unknown> } | undefined;
	store: { recover(): Promise<unknown> };
	warn: (message: string) => void;
};
export const maintenanceTick = (deps: MaintenanceDeps) => async () => {
	try {
		await deps.audit.exportOnce();
	} catch (error) {
		deps.warn(
			`audit export pending: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	try {
		if (deps.approvals) {
			await deps.approvals.reconcile();
			await deps.approvals.recover();
		}
	} catch {
		deps.warn("approval recovery pending");
	}
	try {
		await deps.connections?.reap();
	} catch {
		deps.warn("connection reaping pending");
	}
	try {
		await deps.store.recover();
	} catch {
		deps.warn("terminal recovery pending");
	}
};

/** The span of the gateway request in flight. Set once per request by the
 * handler; read where Promise code enters an Effect runtime, so every
 * transaction a request runs is its child. Absent (CLI, maintenance loop):
 * unchanged, a trace of its own. */
export const requestSpan = new AsyncLocalStorage<Tracer.AnySpan>();
export async function gatewayApp(
	env: Record<string, string | undefined> = process.env,
	{
		unsharedStreamFixture = false,
		issuerFetch,
		issuerDecisionTtlMs,
		issuerVerifyDate,
		requestDeadlineMs = 30000,
		modelConfig: injectedModelConfig,
		quotaNow,
		telemetry: injectedTelemetry,
	}: {
		unsharedStreamFixture?: boolean;
		/** Fixture-only issuer transport; production uses global fetch. */
		issuerFetch?: (
			input: RequestInfo | URL,
			init?: RequestInit,
		) => Promise<Response>;
		issuerDecisionTtlMs?: number;
		issuerVerifyDate?: () => Date | undefined;
		requestDeadlineMs?: number;
		/** Check-only injection for the server-owned adapter configuration. */
		modelConfig?: unknown;
		/** Check-only clock for quota reset derivation. */
		quotaNow?: () => number;
		/** Check-only telemetry layer (TelemetryTest); production reads the env. */
		telemetry?: ReturnType<typeof TelemetryLive>;
	} = {},
) {
	const required = (key: string) => {
		const v = env[key];
		if (!v) throw new Error(`Missing ${key}`);
		return v;
	};
	const origin = required("GATEWAY_ORIGIN");
	const issuer = required("GATEWAY_OIDC_ISSUER");
	const stellarcAuthConfig = issuerConfig(env, GATEWAY_PREFIX, "gateway");
	const stellarcAuth =
		stellarcAuthConfig &&
		issuerTokens(stellarcAuthConfig, issuerFetch, {
			limits: { atOnce: 4, queued: 0, perPerson: 2 },
			decisionTtlMs: issuerDecisionTtlMs,
			verifyDate: issuerVerifyDate,
			warn: (line) => void runtime.runFork(Effect.logWarning(line)),
		});
	const shareOrg = env.GATEWAY_MODEL_SHARE_ORG;
	const shareProject = env.GATEWAY_MODEL_SHARE_CONNECTION;
	const providerUrl = env.GATEWAY_PROVIDER_URL;
	const providerModel = env.GATEWAY_PROVIDER_MODEL;
	const modelAlias =
		env.GATEWAY_MODEL_ALIAS ?? providerModel ?? "local-fixture";
	const providerSecret = env.GATEWAY_PROVIDER_SECRET;
	const messagesProviderUrl = env.GATEWAY_MESSAGES_PROVIDER_URL;
	const messagesProviderModel = env.GATEWAY_MESSAGES_PROVIDER_MODEL;
	const messagesModelAlias =
		env.GATEWAY_MESSAGES_MODEL_ALIAS ?? messagesProviderModel;
	const messagesProviderSecret = env.GATEWAY_MESSAGES_PROVIDER_SECRET;
	const providerEnabled = env.GATEWAY_ENABLE_LIVE === "approved";
	// The legacy stream check intercepts this exact reserved fixture URL.
	const fixture =
		unsharedStreamFixture &&
		providerUrl === "https://provider.invalid/v1/chat/completions";
	const messagesConfigured = [
		messagesProviderUrl,
		messagesProviderModel,
		env.GATEWAY_MESSAGES_MODEL_ALIAS,
		messagesProviderSecret,
	].some((value) => value !== undefined);
	const modelConfigPath = env.GATEWAY_MODEL_CONFIG_PATH;
	const legacyChatConfigured = [
		providerUrl,
		providerModel,
		env.GATEWAY_MODEL_ALIAS,
		providerSecret,
		shareOrg,
		shareProject,
	].some((value) => value !== undefined);
	if (
		(modelConfigPath !== undefined || injectedModelConfig !== undefined) &&
		(legacyChatConfigured || messagesConfigured)
	)
		throw new Error("Invalid adapter model configuration");
	if (modelConfigPath !== undefined && injectedModelConfig !== undefined)
		throw new Error("Invalid adapter model configuration");
	const adapterConfig: AdapterModelConfig | undefined =
		modelConfigPath !== undefined || injectedModelConfig !== undefined
			? validateAdapterModelConfig(
					modelConfigPath !== undefined
						? loadModelConfigFile(modelConfigPath)
						: injectedModelConfig,
				)
			: undefined;
	if (
		adapterConfig &&
		(!providerEnabled ||
			adapterConfig.groups.length !== 0 ||
			adapterConfig.routes.some((route) =>
				route.wires.some((wire) => wire !== "chat"),
			))
	)
		throw new Error("Invalid adapter model configuration");
	if (
		(providerUrl && !fixture) ||
		env.GATEWAY_MODEL_ALIAS !== undefined ||
		(!messagesConfigured &&
			(shareOrg !== undefined || shareProject !== undefined))
	) {
		if (
			!shareOrg ||
			!ORG_ID.test(shareOrg) ||
			!shareProject ||
			!/^[a-z0-9-]{1,64}$/.test(shareProject) ||
			!providerUrl ||
			!providerModel ||
			!providerSecret ||
			/[\r\n]/.test(providerSecret) ||
			!providerEnabled
		) {
			throw new Error("Invalid model share configuration");
		}
	}
	if (
		messagesConfigured &&
		(!shareOrg ||
			!ORG_ID.test(shareOrg) ||
			!shareProject ||
			!/^[a-z0-9-]{1,64}$/.test(shareProject) ||
			!messagesProviderUrl ||
			!messagesProviderModel ||
			!messagesModelAlias ||
			!messagesProviderSecret ||
			/[\r\n]/.test(messagesProviderSecret) ||
			!providerEnabled)
	) {
		throw new Error("Invalid model share configuration");
	}
	const providerRoutes = () => {
		if (!providerEnabled) throw new Denied(503, "live_provider_disabled");
		return validateRoutes([
			{
				alias: modelAlias,
				provider: "glm",
				model: providerModel ?? "glm-5.3",
				protocol: "chat",
				endpoint: providerUrl,
				credential: "glm-key",
			},
		]);
	};
	const shareRoute =
		shareOrg && shareProject && providerUrl ? providerRoutes()[0] : undefined;
	const messagesRoute =
		messagesConfigured && shareOrg && shareProject
			? validateRoutes([
					{
						alias: messagesModelAlias ?? "anthropic-fixture",
						provider: "anthropic",
						model: messagesProviderModel ?? "claude-fixture",
						protocol: "messages",
						endpoint: messagesProviderUrl,
						credential: "anthropic-key",
					},
				])[0]
			: undefined;
	const configuredProviderPaths = [
		...(providerUrl || adapterConfig ? ["/v1/chat/completions"] : []),
		...(messagesRoute ? ["/v1/messages", "/v1/messages/count_tokens"] : []),
	];
	const providerMode =
		providerEnabled && (providerUrl || messagesRoute || adapterConfig)
			? "configured-not-canary-verified"
			: "LOCAL FIXTURE ONLY";
	const integration = configuredIntegration(env);
	const writeFixture = configuredWriteFixture(env);
	const cloudflare = configuredCloudflare(env);
	const vantage = await configuredVantage(env);
	const gmail = configuredGmail(env);
	const integrations: ConfiguredIntegration[] = [
		integration,
		writeFixture,
		cloudflare,
		gmail,
		vantage,
	].flatMap((entry) => (entry ? [entry] : []));
	// Canonical standard base64 of exactly 32 bytes. Approval-gated operations
	// fail closed without it; a malformed value is refused even when unused.
	const approvalKeyText = env.GATEWAY_APPROVAL_KEY;
	let approvalKey: Uint8Array | undefined;
	if (approvalKeyText !== undefined || writeFixture || cloudflare || gmail) {
		const decoded =
			typeof approvalKeyText === "string"
				? Buffer.from(approvalKeyText, "base64")
				: undefined;
		if (
			decoded?.byteLength !== 32 ||
			decoded.toString("base64") !== approvalKeyText
		)
			throw new Error("Invalid approval key configuration");
		approvalKey = new Uint8Array(decoded);
	}
	const pool = new Pool({
		connectionString: required("GATEWAY_DATABASE_URL"),
		max: 4,
		connectionTimeoutMillis: 3000,
		idleTimeoutMillis: 10000,
	});
	// Without a listener, a connection the database closes while idle (a
	// restart does) ends the process. The pool replaces it.
	pool.on("error", (error) =>
		console.error("Idle database connection lost:", error.message),
	);
	// Nor does the pool listen on a connection that is in use: the query on it
	// fails, and that is enough.
	pool.on("connect", (client) => client.on("error", () => {}));
	const sql = postgres(required("GATEWAY_DATABASE_URL"), {
		max: 4,
		connect_timeout: 3,
		idle_timeout: 10,
		onnotice: () => {},
		connection: { statement_timeout: 3000, lock_timeout: 2000 },
	});
	try {
		await assertRuntimeDatabase(sql);
		await bindIdentity(sql, issuer, required("GATEWAY_OIDC_CLIENT"));
		if (stellarcAuthConfig) await assertGatewayIssuer(sql, stellarcAuthConfig);
	} catch (error) {
		await sql.end();
		await pool.end();
		throw error;
	}
	const telemetry = injectedTelemetry ?? TelemetryLive("stellarc-gateway");
	const memoMap = Effect.runSync(Layer.makeMemoMap);
	const runtime = ManagedRuntime.make(telemetry, { memoMap });
	const admissionRuntime = ManagedRuntime.make(
		PgClient.layer({
			url: Redacted.make(required("GATEWAY_DATABASE_URL")),
			maxConnections: 4,
			connectTimeout: 3000,
			acquireTimeout: 3000,
			idleTimeout: 10000,
			applicationName: "stellarc-gateway-admission",
			startupParameters: { statement_timeout: "3000", lock_timeout: "2000" },
			// Hyperdrive supports the named ones of two other clients only.
			prepare: false,
		}).pipe(Layer.provideMerge(SqlTracing), Layer.provide(telemetry)),
		{ memoMap },
	);
	// Built now, outside any request: built lazily, the pool's long-lived
	// fibers would start inside the first request's context and keep it.
	try {
		await admissionRuntime.context();
	} catch (error) {
		await admissionRuntime.dispose();
		await sql.end();
		await pool.end();
		throw error;
	}
	// Separate pool and runtime, same tracer. This is where Promise code
	// enters the admission runtime: under a gateway request the transaction
	// is a child of that request's span rather than a trace of its own.
	const admission: AdmissionTransaction = (work) => {
		const transaction = Effect.flatMap(SqlClient, (sql) =>
			sql.withTransaction(
				Effect.contextWith((context: Context.Context<SqlClient>) => {
					const run = Effect.runPromiseWith(context);
					return Effect.tryPromise({
						try: () =>
							work(
								<Rows extends Row[]>(
									parts: TemplateStringsArray,
									...params: (string | null)[]
								) => run(sql(parts, ...params)) as Promise<Rows>,
								run,
							),
						catch: (error) => error,
					});
				}),
			),
		);
		const parent = requestSpan.getStore();
		return admissionRuntime.runPromise(
			parent ? Effect.withParentSpan(transaction, parent) : transaction,
		);
	};
	const scopesByOrg = new Map<string, Set<string>>();
	for (const entry of integrations) {
		const scopes = scopesByOrg.get(entry.org) ?? new Set<string>();
		for (const operation of entry.operations) scopes.add(operation.scope);
		scopesByOrg.set(entry.org, scopes);
	}
	const operationScopes = integrations.length ? scopesByOrg : undefined;
	const store = gatewayStore(sql, admission, operationScopes);
	const approvals = approvalKey
		? createToolApprovals(store, approvalKey, {
				maxPayloadBytes: 8192,
				maxProjectionBytes: 4096,
				maxPendingPerOrg: 64,
				claimLeaseSeconds: 30,
			})
		: undefined;
	// One durable write per approval-gated operation. Credentials and upstream
	// destinations stay server-side; nothing here is reachable without a grant.
	const writes = new Map<string, ReturnType<typeof approvedWrite>>();
	if (writeFixture && approvals)
		for (const operation of writeFixture.operations)
			writes.set(
				operation.key,
				approvedWrite(store, approvals, {
					org: writeFixture.org,
					scope: operation.scope,
					connection: writeFixture.connection,
					name: operation.key,
					plan: operation.plan,
					resolveCredential: writeFixture.resolveCredential,
					finalize: (data) => publicOutput(operation, data),
				}),
			);
	if (cloudflare && approvals)
		for (const operation of cloudflare.operations)
			writes.set(
				operation.key,
				approvedWrite(store, approvals, {
					org: cloudflare.org,
					scope: operation.scope,
					connection: cloudflare.connection,
					name: operation.key,
					plan: operation.plan,
					resolveCredential: cloudflare.resolveCredential,
					limits: cloudflareOperationBounds,
					// PR484-R1-4: one shared projection config, shipped and checked.
					...cloudflareProjection,
					finalize: (data) => publicOutput(operation, data),
				}),
			);
	// Per-user OAuth upstream connections (S6). The connection key is required
	// whenever a connection binding is configured, not only for approvals.
	let connections: ReturnType<typeof upstreamConnections> | undefined;
	if (gmail) {
		const keyText = env.GATEWAY_CONNECTION_KEY;
		const decoded =
			typeof keyText === "string" ? Buffer.from(keyText, "base64") : undefined;
		if (decoded?.byteLength !== 32 || decoded.toString("base64") !== keyText)
			throw new Error("Invalid connection key configuration");
		const endpoint = (name: string, fallback: string) => {
			const value = env[name] ?? fallback;
			const url = new URL(value);
			const loopback =
				url.protocol === "http:" &&
				["127.0.0.1", "[::1]"].includes(url.hostname) &&
				env.GATEWAY_GOOGLE_LOOPBACK === "1";
			if (url.protocol !== "https:" && !loopback)
				throw new Error("Invalid Google endpoint configuration");
			return value;
		};
		connections = upstreamConnections(store, approvals, {
			org: gmail.org,
			key: new Uint8Array(decoded),
			clientId: required("GATEWAY_GOOGLE_CLIENT_ID"),
			clientSecret: required("GATEWAY_GOOGLE_CLIENT_SECRET"),
			hostedDomains: (env.GATEWAY_GOOGLE_HOSTED_DOMAINS ?? "")
				.split(",")
				.map((domain) => domain.trim())
				.filter(Boolean),
			redirectUri: `${origin}/manage/connections/callback`,
			endpoints: {
				authorize: endpoint(
					"GATEWAY_GOOGLE_AUTHORIZE",
					"https://accounts.google.com/o/oauth2/v2/auth",
				),
				token: endpoint(
					"GATEWAY_GOOGLE_TOKEN",
					"https://oauth2.googleapis.com/token",
				),
				jwks: endpoint(
					"GATEWAY_GOOGLE_JWKS",
					"https://www.googleapis.com/oauth2/v3/certs",
				),
				issuer: env.GATEWAY_GOOGLE_ISSUER ?? "https://accounts.google.com",
			},
		});
		gmail.attach(connections);
		if (approvals)
			for (const operation of gmail.operations)
				if (
					operation.definition.kind === "api" &&
					operation.definition.method !== "GET"
				)
					writes.set(
						operation.key,
						approvedWrite(store, approvals, {
							org: gmail.org,
							scope: operation.scope,
							connection: gmail.connection,
							name: operation.key,
							plan: operation.plan,
							resolveCredential: gmail.resolveCredential,
							limits: gmailOperationBounds,
							perUser: gmail.perUser,
							detail: gmail.detail,
							wireBody: gmail.wireBody,
							finalize: (data) => publicOutput(operation, data),
						}),
					);
	}
	const audit = auditExporter(
		sql,
		required("OTEL_EXPORTER_OTLP_ENDPOINT"),
		(line) => void runtime.runFork(Effect.logError(line)),
	);
	const auth = gatewayAuth({
		origin,
		issuer,
		clientId: required("GATEWAY_OIDC_CLIENT"),
		clientSecret: required("GATEWAY_OIDC_SECRET"),
		secret: required("GATEWAY_AUTH_SECRET"),
		database: pool,
		authorizationEndpoint: required("GATEWAY_OIDC_AUTHORIZE"),
		tokenEndpoint: required("GATEWAY_OIDC_TOKEN"),
		jwksUri: required("GATEWAY_OIDC_JWKS"),
		approved: store.human,
		audit: store.securityEvent,
	});
	// ponytail: 8 requests at once. One caller has at most half of them, so one
	// person's calls never refuse another's, and the sign-in routes, where
	// nobody is known yet, share 2. Raising 8 is a measured change: see the
	// memory note below.
	const places = 8;
	const callerPlaces = 4;
	const openPlaces = 2;
	/** A request that holds a place: whom it counts for, and the bytes of its
	 * body. Taking it out of `seats` gives back everything it held. */
	type Seat = { names: Set<string>; bytes: number };
	const seats = new Set<Seat>();
	const seatsOf = (name: string) =>
		[...seats].filter((seat) => seat.names.has(name));
	const bytesOf = (held: Iterable<Seat>) => {
		let bytes = 0;
		for (const seat of held) bytes += seat.bytes;
		return bytes;
	};
	const callerFull = () => new RetryDenied(429, "caller_capacity", "1");
	/** Counts this request for one more name, or refuses it. It is counted for
	 * the credential it sent from the start, and for the person or principal
	 * behind it as soon as that is known. */
	const countFor = (seat: Seat, name: string) => {
		if (seat.names.has(name)) return;
		if (seatsOf(name).length >= callerPlaces) throw callerFull();
		seat.names.add(name);
	};
	// ponytail: process-wide byte budget for large request bodies, held from the
	// first byte until the response ends (a stream holds it for its lifetime). 8 x 32 MiB measured ~1.1 GiB RSS without it and 465-538 MiB with it
	// (5-6x the admitted bytes: chunks, text, parsed, re-encoded, upload copy).
	// Bodies capped at 64 KiB are not charged (8 slots x 64 KiB = 0.5 MiB), so a
	// held upstream cannot starve chat, MCP or auth. Stream-through removes it.
	// One caller has at most half: room for one body of the largest size.
	const bodyBudget = 64 * 1024 * 1024;
	let stopping = false;
	const controllers = new Set<AbortController>();
	const finalizers = new Set<Promise<void>>();
	const requests = new Set<Promise<Response>>();
	const authorities = new Set<Promise<void>>();
	const mcp = mcpGateway(
		origin,
		telemetry,
		memoMap,
		integrations,
		providerMode,
		approvals
			? {
					writes,
					approvals,
					approvalUrl: (requestId) => `${origin}/#approvals/${requestId}`,
				}
			: undefined,
	);
	const maintenance = maintenanceTick({
		audit,
		approvals,
		connections,
		store,
		warn: (message) => void runtime.runFork(Effect.logWarning(message)),
	});
	const exportLoop = runtime.runFork(
		Effect.forever(
			// Approvals first: a committed enqueue run is completed, then
			// expiry and stale dispatches are classified, then connection
			// reaping (with or without an approval host), then the ordinary
			// run recovery settles whatever those chose.
			Effect.tryPromise(maintenance).pipe(
				Effect.andThen(Effect.sleep("5 seconds")),
			),
		),
	);
	function trace(headers: Headers) {
		const value = headers.get("traceparent");
		if (!value) return undefined;
		if (!/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/.test(value))
			throw new Denied(400, "invalid_trace_context");
		const [, traceId, spanId, flags] = value.split("-");
		if (/^0+$/.test(traceId) || /^0+$/.test(spanId))
			throw new Denied(400, "invalid_trace_context");
		return Tracer.externalSpan({ traceId, spanId, sampled: flags === "01" });
	}
	async function body(
		request: Request,
		signal: AbortSignal,
		seat: Seat,
		limit = 64 * 1024,
	) {
		if (signal.aborted) throw new Denied(408, "request_deadline");

		const length = Number(request.headers.get("content-length") ?? 0);
		if (!Number.isSafeInteger(length) || length < 0 || length > limit)
			throw new Denied(413, "body_limit");
		const reader = request.body?.getReader();
		if (!reader) return {};
		let reserved = 0;
		// Only observed bytes are charged: a declared length costs nothing, so a
		// slow sender cannot pin the budget without uploading. The charge stays
		// on the request's seat, released with it: when handle() returns or,
		// for a stream, when it settles (Bun's fetch keeps the upload until the
		// response ends, oven-sh/bun#47790). A refused body frees its share now.
		const reserve = (bytes: number) => {
			if (limit <= 64 * 1024 || bytes <= reserved) return;
			const more = bytes - reserved;
			if (
				bytesOf(seats) + more > bodyBudget ||
				[...seat.names].some(
					(name) => bytesOf(seatsOf(name)) + more > bodyBudget / 2,
				)
			)
				throw new RetryDenied(429, "body_capacity", "1");
			seat.bytes += more;
			reserved = bytes;
		};
		try {
			return await readBody(signal, limit, reader, reserve);
		} catch (error) {
			seat.bytes -= reserved;
			void reader.cancel().catch(() => {});
			throw error;
		}
	}
	async function readBody(
		signal: AbortSignal,
		limit: number,
		reader: ReadableStreamDefaultReader<Uint8Array>,
		reserve: (bytes: number) => void,
	) {
		const chunks: Uint8Array[] = [];
		let size = 0;
		let rejectAbort!: (error: Error) => void;
		const interrupted = new Promise<never>((_, reject) => {
			rejectAbort = reject;
		});
		const cancel = () => {
			rejectAbort(new Denied(408, "request_deadline"));
			void reader.cancel().catch(() => {});
		};
		signal.addEventListener("abort", cancel, { once: true });
		try {
			if (signal.aborted) cancel();
			for (;;) {
				const r = await Promise.race([reader.read(), interrupted]);
				if (signal.aborted) throw new Denied(408, "request_deadline");
				if (r.done) break;
				size += r.value.byteLength;
				if (size > limit) throw new Denied(413, "body_limit");
				reserve(size);
				chunks.push(r.value);
			}
		} catch (error) {
			void reader.cancel().catch(() => {});
			throw error;
		} finally {
			signal.removeEventListener("abort", cancel);
			reader.releaseLock();
		}
		const text = Buffer.concat(chunks).toString();
		try {
			return text ? JSON.parse(text) : {};
		} catch {
			throw new Denied(400, "invalid_json");
		}
	}
	async function signedIn(request: Request, seat: Seat) {
		const session = await auth.session(request.headers);
		if (!session) throw new Denied(401, "sign_in_required");
		const p = await store.fromHuman(session.user.id);
		countFor(seat, `principal:${p.id}`);
		return p;
	}
	async function browser(request: Request, seat: Seat) {
		if (request.headers.get("origin") !== origin)
			throw new Denied(403, "origin_denied");
		return signedIn(request, seat);
	}
	/** The first answer about an issuer token. The person is counted before
	 * anything waits for the issuer. */
	async function admitPerson(
		tokens: NonNullable<typeof stellarcAuth>,
		token: string,
		request: Request,
		signal: AbortSignal,
		seat: Seat,
	) {
		const who = await tokens.admit(
			token,
			request.headers.get("x-stellarc-org") ?? undefined,
			signal,
			(subject) => countFor(seat, `person:${subject}`),
		);
		// This Gateway's own refusal, not the issuer's: like the other refusals
		// for being full, it writes no audit row.
		if (who.failure instanceof RetryDenied) throw who.failure;
		return who;
	}
	const jwtShape = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
	const credentialShape = (value: string) =>
		/^[A-Za-z0-9_-]{43}$/.test(value) ||
		(stellarcAuth !== undefined && jwtShape.test(value));
	const parseBearer = (request: Request) => {
		const value = /^Bearer ([^\s]+)$/.exec(
			request.headers.get("authorization") ?? "",
		)?.[1];
		return value && credentialShape(value) ? value : "";
	};
	const signInPath = (path: string) =>
		path.startsWith("/api/auth/") || path === "/auth/login";
	const approvalId =
		/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
	// Any single path segment matches, so a malformed id takes the same route,
	// the same authentication and the same body as a well-formed unknown one.
	const machineDecision = /^\/v1\/approvals\/([^/]+)\/decide$/;
	const browserDecision = /^\/manage\/approvals\/([^/]+)\/decide$/;
	const browserDetail = /^\/manage\/approvals\/([^/]+)$/;
	// A malformed id is looked up as an id that never exists, so the store
	// answers it exactly as it answers any unknown id.
	const neverAnApproval = "00000000-0000-4000-8000-000000000000";
	const approvalOf = (id: string) =>
		approvalId.test(id) ? id : neverAnApproval;
	// What a human sees of an approval: ids, state, expiry and the redacted
	// projection. Never the envelope, the frozen arguments or a credential.
	const redactedApproval = (row: Record<string, unknown>) => ({
		id: row.id,
		state: row.state,
		operation: row.operation,
		projection: row.projection,
		createdAt: row.created_at,
		expiresAt: row.expires_at,
		runId: row.run_id,
		dispatchRunId: row.dispatch_run_id ?? null,
		...("decided_by" in row
			? { decidedBy: row.decided_by ?? null, decidedAt: row.decided_at ?? null }
			: {}),
	});
	const requireManager = (p: { origin: string; permissions: string[] }) => {
		if (p.origin !== "local" || !p.permissions.includes("manage"))
			throw new Denied(403, "manage_required");
	};
	// A body that carries exactly these keys and nothing else.
	const onlyKeys = (value: unknown, keys: readonly string[]) =>
		!!value &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Object.keys(value).sort().join() === [...keys].sort().join();
	const onlyAction = (value: unknown, actions: readonly string[]) =>
		!!value &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Object.keys(value).join() === "action" &&
		actions.includes((value as { action: string }).action);
	const parseMessagesCredential = (request: Request) => {
		const authorization = request.headers.get("authorization");
		const apiKeyHeader = request.headers.get("x-api-key");
		const bearer = authorization === null ? "" : parseBearer(request);
		const apiKey =
			apiKeyHeader !== null && credentialShape(apiKeyHeader)
				? apiKeyHeader
				: "";
		if (
			authorization !== null &&
			apiKeyHeader !== null &&
			(!bearer || !apiKey || bearer !== apiKey)
		)
			return ""; // authorize() denies 401 and records call.deny
		return bearer || apiKey;
	};
	const chatShares =
		shareRoute && shareOrg && shareProject
			? modelShares(store, shareOrg, shareProject, shareRoute)
			: undefined;
	const messagesShares =
		messagesRoute && shareOrg && shareProject
			? modelShares(store, shareOrg, shareProject, messagesRoute)
			: undefined;
	const adapterStates = adapterConfig
		? adapterConfig.routes.flatMap((item) =>
				item.wires.map((wire) => {
					const binding = adapterConnection(adapterConfig, item.connection);
					const adapter = adapterById(binding.adapterId);
					const providerRoute = adapterProviderRoute(adapterConfig, item, wire);
					return {
						item,
						wire,
						binding,
						adapter,
						providerRoute,
						shares: modelShares(
							store,
							binding.org,
							binding.connection,
							providerRoute,
						),
					};
				}),
			)
		: [];
	const catalog = (visible: {
		chat: boolean;
		messages: boolean;
		adapterAliases?: ReadonlySet<string>;
	}) => {
		const configured: ProviderRoute[] = [];
		if (providerUrl && visible.chat)
			configured.push(...(shareRoute ? [shareRoute] : providerRoutes()));
		if (visible.messages && messagesRoute) configured.push(messagesRoute);
		if (adapterConfig && visible.adapterAliases)
			configured.push(
				...adapterProviderRoutes(adapterConfig).filter((route) =>
					visible.adapterAliases?.has(route.alias),
				),
			);
		const fixture =
			!providerUrl && !adapterConfig && visible.chat
				? [
						{
							id: modelAlias,
							object: "model",
							owned_by: "local-fixture",
						},
					]
				: [];
		const seen = new Set<string>();
		return {
			object: "list",
			data: [...fixture, ...modelCatalog(configured).data].filter(
				(model) => !seen.has(model.id) && !!seen.add(model.id),
			),
		};
	};
	class RetryDenied extends Denied {
		constructor(
			status: number,
			reason: string,
			readonly retryAfter?: string,
		) {
			super(status, reason);
		}
	}
	class QuotaDenied extends RetryDenied {
		constructor(
			retryAfter: string | undefined,
			readonly resetAt: number | undefined,
			readonly scope: "account" | "model",
		) {
			super(429, "quota_exhausted", retryAfter);
		}
	}
	const anthropicErrorType = (status: number) => {
		if (status === 401) return "authentication_error";
		if (status === 403) return "permission_error";
		if (status === 404) return "not_found_error";
		if (status === 408) return "timeout_error";
		if (status === 413) return "request_too_large";
		if (status === 429) return "rate_limit_error";
		if (status >= 500) return "api_error";
		return "invalid_request_error";
	};
	const nativeMessagesPath = (path: string) =>
		path === "/v1/messages" || path === "/v1/messages/count_tokens";
	/** The organization that the org-scoped Chat path names, or nothing. */
	const chatOrg = (path: string) => {
		const org = /^\/orgs\/([^/]+)\/v1\/chat\/completions$/.exec(path)?.[1];
		return org !== undefined && ORG_ID.test(org) ? org : undefined;
	};
	const modelPath = (path: string) =>
		nativeMessagesPath(path) ||
		path === "/v1/chat/completions" ||
		path === "/v1/models" ||
		chatOrg(path) !== undefined;
	const adapterChatPath = (path: string) =>
		adapterConfig !== undefined &&
		(path === "/v1/chat/completions" || chatOrg(path) !== undefined);
	const openaiErrorType = (status: number) => {
		if (status === 401) return "authentication_error";
		if (status === 403) return "permission_error";
		if (status === 404) return "not_found_error";
		if (status === 408) return "timeout_error";
		if (status === 413) return "request_too_large";
		if (status === 429) return "rate_limit_error";
		if (status >= 500) return "server_error";
		return "invalid_request_error";
	};
	const errorResponse = (
		path: string,
		error: Denied,
		responseHeaders: Record<string, string>,
		requestId?: string,
	) => {
		const retry: Record<string, string> =
			error instanceof RetryDenied && error.retryAfter
				? { "retry-after": error.retryAfter }
				: {};
		const generated: Record<string, string> =
			requestId && modelPath(path) ? { "x-request-id": requestId } : {};
		const authenticate: Record<string, string> =
			path === "/mcp" && error.status === 401
				? {
						"www-authenticate": stellarcAuth
							? `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`
							: 'Bearer realm="stellarc-gateway"',
					}
				: {};
		const errorHeaders = {
			...responseHeaders,
			...generated,
			...retry,
			...authenticate,
		};
		if (adapterChatPath(path)) {
			const resetAtIso =
				error instanceof QuotaDenied ? quotaResetIso(error.resetAt) : undefined;
			return Response.json(
				{
					error: {
						message: error.reason,
						type: openaiErrorType(error.status),
						code: error.reason,
						...(error instanceof QuotaDenied
							? {
									code: "quota_exhausted",
									scope: error.scope,
									...(resetAtIso === undefined ? {} : { reset_at: resetAtIso }),
								}
							: {}),
					},
				},
				{ status: error.status, headers: errorHeaders },
			);
		}
		if (!nativeMessagesPath(path))
			return Response.json(
				{ error: error.reason },
				{ status: error.status, headers: errorHeaders },
			);
		return Response.json(
			{
				type: "error",
				error: {
					type: anthropicErrorType(error.status),
					message: error.reason,
				},
			},
			{
				status: error.status,
				headers: errorHeaders,
			},
		);
	};
	const securityHeaders = () => ({
		"cache-control": "no-store",
		"referrer-policy": "no-referrer",
		"x-content-type-options": "nosniff",
		"content-security-policy":
			"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
	});
	function handler(request: Request): Promise<Response> {
		if (stopping) {
			const path = new URL(request.url).pathname;
			if (modelPath(path))
				return Promise.resolve(
					errorResponse(
						path,
						new Denied(503, "stopping"),
						securityHeaders(),
						crypto.randomUUID(),
					),
				);
			return Promise.resolve(new Response("stopping", { status: 503 }));
		}
		const promise = Promise.resolve().then(() => handle(request));
		requests.add(promise);
		void promise.then(
			() => requests.delete(promise),
			() => requests.delete(promise),
		);
		return promise;
	}
	async function handle(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const headers = securityHeaders();
		const requestId = crypto.randomUUID();
		if (url.origin !== origin)
			return new Response("wrong origin", { status: 400, headers });
		if (request.method === "GET" && url.pathname === "/health")
			return Response.json(
				{
					service: "stellarc-gateway",
					status: "ready",
					provider: providerMode,
					providerRoutes: configuredProviderPaths,
				},
				{ headers },
			);
		if (
			url.pathname === "/.well-known/oauth-protected-resource/mcp" &&
			request.method === "GET"
		) {
			if (!stellarcAuthConfig)
				return new Response("not_found", { status: 404, headers });
			return Response.json(
				{
					resource: `${origin}/mcp`,
					authorization_servers: [stellarcAuthConfig.origin],
					bearer_methods_supported: ["header"],
					resource_name: "Stellarc Gateway",
				},
				{ headers },
			);
		}
		if (url.pathname === "/" && request.method === "GET")
			return new Response(
				await Bun.file(new URL("./console.html", import.meta.url)).text(),
				{ headers: { ...headers, "content-type": "text/html; charset=utf-8" } },
			);
		if (url.pathname === "/console.js" && request.method === "GET")
			return new Response(
				await Bun.file(new URL("./console.js", import.meta.url)).text(),
				{ headers: { ...headers, "content-type": "text/javascript" } },
			);
		if (url.pathname === "/console.css" && request.method === "GET")
			return new Response(
				await Bun.file(new URL("./console.css", import.meta.url)).text(),
				{ headers: { ...headers, "content-type": "text/css" } },
			);
		const seat: Seat = { names: new Set(), bytes: 0 };
		const sent =
			request.headers.get("authorization")?.replace(/^Bearer /, "") ??
			request.headers.get("x-api-key") ??
			request.headers.get("cookie");
		let full: Denied | undefined;
		if (signInPath(url.pathname)) {
			if (seatsOf("open").length >= openPlaces)
				full = new RetryDenied(429, "capacity", "1");
			seat.names.add("open");
		} else if (sent) {
			// What a token says of itself can refuse it here, but takes none of
			// that person's places: anyone can write a name in a token.
			const subject = claimedSubject(sent);
			if (
				seatsOf(`sent:${sent}`).length >= callerPlaces ||
				(subject !== undefined &&
					seatsOf(`person:${subject}`).length >= callerPlaces)
			)
				full = callerFull();
			seat.names.add(`sent:${sent}`);
		}
		if (full)
			return errorResponse(
				url.pathname,
				full,
				{ ...headers, "x-request-id": requestId },
				requestId,
			);
		if (stopping || seats.size >= places) {
			if (
				adapterChatPath(url.pathname) ||
				(messagesRoute !== undefined && nativeMessagesPath(url.pathname))
			)
				return errorResponse(
					url.pathname,
					new Denied(429, "capacity"),
					headers,
					requestId,
				);
			return new Response("capacity", {
				status: 429,
				headers: { ...headers, "x-request-id": requestId },
			});
		}
		seats.add(seat);
		let transferred = false;
		const abort = new AbortController();
		controllers.add(abort);
		const disconnect = () => abort.abort();
		request.signal.addEventListener("abort", disconnect, { once: true });
		if (request.signal.aborted) abort.abort();
		const timer = setTimeout(
			() => abort.abort(new Denied(408, "request_deadline")),
			requestDeadlineMs,
		);
		const release = () => {
			seats.delete(seat);
			clearTimeout(timer);
			controllers.delete(abort);
			request.signal.removeEventListener("abort", disconnect);
		};
		let finishModelCall:
			| ((outcome: "completed" | "cancelled" | "failed") => Promise<void>)
			| undefined;
		let cleanupModelCall: (() => void) | undefined;
		// The root span ends with the request, not with its headers: a
		// streamed body ends later, by completion, failure, abort or cancel.
		const requestScope = Effect.runSync(Scope.make());
		const endRequestSpan = () =>
			Effect.runSync(Scope.close(requestScope, Exit.void));
		try {
			const parent = trace(request.headers);
			let runId: string | undefined;
			// One admitted run per tool call; a code-mode request can hold several.
			const terminals = new Map<string, Promise<void>>();
			const settle = (
				id: string,
				outcome: "completed" | "cancelled" | "failed",
			) => {
				let terminal = terminals.get(id);
				if (!terminal) {
					const settled = Promise.resolve().then(async () => {
						for (let attempt = 0; ; attempt++) {
							try {
								await store.finish(id, outcome);
								return;
							} catch (error) {
								if (attempt === 2) throw error;
								await new Promise((resolve) => setTimeout(resolve, 100));
							}
						}
					});
					terminal = settled;
					terminals.set(id, settled);
					finalizers.add(settled);
					void settled.then(
						() => finalizers.delete(settled),
						() => finalizers.delete(settled),
					);
				}
				return terminal;
			};
			const finish = (outcome: "completed" | "cancelled" | "failed") =>
				runId ? settle(runId, outcome) : Promise.resolve();
			return await runtime.runPromise(
				Effect.gen(function* () {
					const span = yield* Effect.currentSpan;
					yield* Effect.annotateCurrentSpan({
						"request.id": requestId,
						"http.request.method": request.method,
						"http.route": url.pathname.startsWith("/manage/")
							? "/manage/:action"
							: url.pathname === "/mcp"
								? "/mcp"
								: machineDecision.test(url.pathname)
									? "/v1/approvals/:id/decide"
									: url.pathname === "/v1/models" ||
											url.pathname === "/v1/chat/completions" ||
											url.pathname === "/v1/messages" ||
											url.pathname === "/v1/messages/count_tokens"
										? url.pathname
										: "/orgs/:org/v1/chat/completions",
					});
					// Everything this request runs sees its span, and only its own:
					// never one a client sent.
					const inRequest = (work: () => Promise<Response>) => () =>
						requestSpan.run(span, work);
					return yield* Effect.tryPromise({
						try: inRequest(async () => {
							if (signInPath(url.pathname)) {
								// No sign-in route uses a body, so none is read: a stranger
								// who sends one slowly would hold a place meanwhile.
								const authHeaders = new Headers(request.headers);
								authHeaders.delete("content-length");
								authHeaders.delete("content-type");
								authHeaders.delete("transfer-encoding");
								let rejectDeadline!: (error: Error) => void;
								const deadline = new Promise<never>((_, reject) => {
									rejectDeadline = reject;
								});
								const interrupted = () =>
									rejectDeadline(new Denied(408, "request_deadline"));
								abort.signal.addEventListener("abort", interrupted, {
									once: true,
								});
								try {
									if (abort.signal.aborted)
										throw new Denied(408, "request_deadline");
									const response = await Promise.race([
										auth.handler(
											new Request(request.url, {
												method: request.method,
												headers: authHeaders,
												signal: abort.signal,
											}),
										),
										deadline,
									]);
									const secured = new Response(response.body, response);
									for (const [key, value] of Object.entries(headers))
										secured.headers.set(key, value);
									return secured;
								} finally {
									abort.signal.removeEventListener("abort", interrupted);
								}
							}
							if (
								request.method === "GET" &&
								(url.pathname === "/manage/approvals" ||
									browserDetail.test(url.pathname))
							) {
								// Browser session only: a bearer on /manage/ is not a
								// credential here and never falls through to a machine path.
								// Page parameters are judged before the session is read.
								const limitText = url.searchParams.get("limit");
								const cursor = url.searchParams.get("cursor") ?? undefined;
								if (
									(limitText !== null &&
										(!/^\d{1,2}$/.test(limitText) ||
											Number(limitText) < 1 ||
											Number(limitText) > 50)) ||
									(cursor !== undefined && cursor.length > 200)
								)
									throw new Denied(400, "invalid_page");
								const p = await signedIn(request, seat);
								// An issuer-synced human is not a local one: the same answer
								// for every id, listed or not.
								if (p.origin !== "local")
									throw new Denied(403, "human_required");
								if (!approvals) throw new Denied(404, "not_found");
								if (url.pathname === "/manage/approvals") {
									const page = await approvals.queue(p.org, {
										all: true,
										...(limitText === null ? {} : { limit: Number(limitText) }),
										...(cursor === undefined ? {} : { before: cursor }),
									});
									return Response.json(
										{
											approvals: page.rows.map(redactedApproval),
											next: page.next ?? null,
										},
										{ headers },
									);
								}
								const id = (
									browserDetail.exec(url.pathname) as RegExpExecArray
								)[1];
								return Response.json(
									redactedApproval(
										await approvals.detail(p.org, approvalOf(id)),
									),
									{ headers },
								);
							}
							if (
								request.method === "GET" &&
								(url.pathname === "/manage/connections" ||
									url.pathname === "/manage/connections/callback")
							) {
								// Browser session only. Not configured: the same answer as any unknown
								// route, before the session is read.
								if (!connections) throw new Denied(404, "not_found");
								const p = await signedIn(request, seat);
								requireManager(p);
								if (url.pathname === "/manage/connections")
									return Response.json(
										{ connections: await connections.list(p.org) },
										{ headers },
									);
								// The callback's only authority is the operator's own session: the consent
								// row is consumed first, then this principal must equal the row's
								// operator. The result is a closed code on a fixed path, never a
								// state-carried URL.
								const result = await connections.callback(
									{ id: p.id, org: p.org },
									url.searchParams,
								);
								return new Response(null, {
									status: 302,
									headers: {
										...headers,
										location: `${origin}/#connections=${result}`,
									},
								});
							}
							if (
								url.pathname === "/manage/status" &&
								request.method === "GET"
							) {
								const p = await signedIn(request, seat);
								// Operation grants are minted only by a local operator who
								// holds `manage`; they are listed to nobody else, neither in
								// `mcpOperations` nor inside any principal's `permissions`.
								const canManage =
									p.origin === "local" && p.permissions.includes("manage");
								const isOperationGrant = (permission: string) =>
									permission.startsWith("mcp:") && permission !== "mcp:status";
								const principals = (
									await sql`SELECT id,kind,permissions,enabled FROM gw_principal WHERE org=${p.org} ORDER BY kind,id`
								).map((row) =>
									canManage
										? row
										: {
												...row,
												permissions: (row.permissions as string[]).filter(
													(permission) => !isOperationGrant(permission),
												),
											},
								);
								const credentials =
									await sql`SELECT c.id,c.principal,c.expires_at,c.revoked FROM gw_credential c JOIN gw_principal p ON p.id=c.principal WHERE p.org=${p.org}`;
								const delegations =
									await sql`SELECT id,parent,actor,subject,actions,expires_at,remaining,revoked FROM gw_delegation WHERE org=${p.org}`;
								const state =
									await sql`SELECT seq::text,delivered::text,gap FROM gw_audit_state WHERE org=${p.org}`;
								return Response.json(
									{
										principal: p,
										principals,
										credentials,
										delegations,
										audit: state[0] ?? null,
										provider:
											providerMode === "LOCAL FIXTURE ONLY"
												? "Local fixture — no inference"
												: "Configured — live canary not verified",
										providerRoutes: configuredProviderPaths,
										// Integration operations are reached through `call`, never listed.
										mcp: mcp.tools.join(", "),
										mcpOperations: canManage
											? integrations
													.filter((entry) => entry.org === p.org)
													.flatMap(operationsOf)
													.map((operation) => ({
														action: operation.scope,
														integration: operation.integrationId,
														operation: operation.operation,
														title: operation.title,
														description: operation.description,
													}))
											: [],
										origin,
									},
									{ headers },
								);
							}
							if (
								url.pathname.startsWith("/manage/") &&
								request.method === "POST"
							) {
								const p = await browser(request, seat);
								const data = await body(request, abort.signal, seat);
								let result: unknown;
								const decision = browserDecision.exec(url.pathname);
								if (decision) {
									if (!approvals) throw new Denied(404, "not_found");
									if (!onlyAction(data, ["accept", "decline", "cancel"]))
										throw new Denied(400, "invalid_action");
									await approvals.decide(
										approvalOf(decision[1]),
										p.org,
										p.id,
										data.action,
										"browser",
									);
									return Response.json({ decided: data.action }, { headers });
								}
								const connectionRoute =
									/^\/manage\/connections\/(?:start|([^/]+)\/disconnect)$/.exec(
										url.pathname,
									);
								if (connectionRoute) {
									if (!connections) throw new Denied(404, "not_found");
									requireManager(p);
									if (connectionRoute[1] !== undefined) {
										if (!onlyKeys(data, []))
											throw new Denied(400, "invalid_action");
										return Response.json(
											await connections.disconnect(
												{ id: p.id, org: p.org },
												connectionRoute[1],
											),
											{ headers },
										);
									}
									if (
										!onlyKeys(data, ["agent"]) ||
										typeof data.agent !== "string"
									)
										throw new Denied(400, "invalid_request");
									return Response.json(
										{
											authorizeUrl: await connections.start(
												{ id: p.id, org: p.org },
												data.agent,
											),
										},
										{ headers },
									);
								}
								if (url.pathname === "/manage/agents")
									result = { id: await store.createAgent(p.id, data.actions) };
								else if (url.pathname === "/manage/credentials")
									result = await store.issue(p.id, data.principal, data.ttl);
								else if (url.pathname === "/manage/revoke") {
									await store.revoke(p.id, data.id, data.delegation === true);
									result = { revoked: true };
								} else if (url.pathname === "/manage/delegations")
									result = { id: await store.delegate(p.id, data.actor, data) };
								else throw new Denied(404, "not_found");
								return Response.json(result, { headers });
							}
							const machine = machineDecision.exec(url.pathname);
							if (machine) {
								// Bearer-only, no cookie, no delegation. The caller is known
								// before the body is read, so a stranger's slow body holds no
								// place. A malformed body spends no run and no audit row.
								if (!approvals || request.method !== "POST")
									return new Response("not_found", { status: 404, headers });
								if (
									request.headers.has("cookie") ||
									request.headers.has("x-stellarc-delegation")
								)
									throw new Denied(400, "invalid_request");
								const bearer = parseBearer(request);
								if (!bearer) throw new Denied(401, "invalid_credential");
								const identified = async () => {
									if (!stellarcAuth || !jwtShape.test(bearer)) return bearer;
									const person = await admitPerson(
										stellarcAuth,
										bearer,
										request,
										abort.signal,
										seat,
									);
									abort.signal.throwIfAborted();
									return person;
								};
								let who: string | VerifiedIdentity = await identified();
								// Authenticate only (admit=false: no run). Cancel needs the
								// ordinary caller authority; accept needs the exact grant.
								// The final decision is decide()'s, under the row lock.
								const authorized = (action: string) =>
									store.authorize(
										who,
										undefined,
										action,
										requestId,
										span.traceId,
										undefined,
										false,
									);
								// Whoever is nobody is refused and recorded by `authorized`.
								if (typeof who === "string") {
									const holder = await store
										.holder(who)
										.catch(
											async () => (await authorized("mcp:status")).principal,
										);
									countFor(seat, `principal:${holder.id}`);
								} else if (who.failure) await authorized("mcp:status");
								const input = await body(request, abort.signal, seat);
								if (!onlyAction(input, ["cancel", "accept"]))
									throw new Denied(400, "invalid_action");
								// The body may have taken a while: what they may do now. A
								// static credential is read again by `authorized` anyway.
								who = await identified();
								const caller = await authorized(
									input.action === "accept" ? "approvals:accept" : "mcp:status",
								);
								await approvals.decide(
									approvalOf(machine[1]),
									caller.principal.org,
									caller.principal.id,
									input.action,
									"machine",
								);
								return Response.json({ decided: input.action }, { headers });
							}
							const delegation =
								request.headers.get("x-stellarc-delegation") ?? undefined;
							let org = chatOrg(url.pathname);
							// Clients that only take a base URL use <origin>/v1. Their org
							// comes from the credential, as on /mcp: for an issuer token
							// it is the org x-stellarc-org selected and the live decision
							// authorized, never the path.
							const chat =
								org !== undefined || url.pathname === "/v1/chat/completions";
							const messagesCreate =
								messagesRoute !== undefined && url.pathname === "/v1/messages";
							const countTokens =
								messagesRoute !== undefined &&
								url.pathname === "/v1/messages/count_tokens";
							const messages = messagesCreate || countTokens;
							const models =
								request.method === "GET" && url.pathname === "/v1/models";
							if (url.pathname !== "/mcp" && !chat && !messages && !models)
								return new Response("not_found", { status: 404, headers });
							// Refused here, ahead of every credential: no issuer call, no
							// audit row and no body read is spent on an invalid mode.
							if (url.pathname === "/mcp") {
								const elicitationModes =
									url.searchParams.getAll("elicitation_mode");
								if (
									elicitationModes.length > 1 ||
									(elicitationModes.length === 1 &&
										!["default", "browser"].includes(elicitationModes[0]))
								)
									throw new Denied(400, "unsupported_elicitation_mode");
							}
							const raw = messages
								? parseMessagesCredential(request)
								: parseBearer(request);
							// Decide an issuer bearer before the admission lock. The route's
							// first authorization uses that answer; every later one asks again.
							const issuer = stellarcAuth;
							let credential: string | VerifiedIdentity = raw;
							const orgHeader =
								request.headers.get("x-stellarc-org") ?? undefined;
							let current = async () => credential;
							if (issuer && jwtShape.test(raw)) {
								credential = await admitPerson(
									issuer,
									raw,
									request,
									abort.signal,
									seat,
								);
								// A request whose client left while the issuer was still being
								// asked has its own outcome: nothing is recorded against
								// a caller that is gone, only counted. The request's
								// own deadline and server shutdown end it the same way
								// and are not counted.
								if (abort.signal.aborted) {
									if (request.signal.aborted)
										await runtime.runPromise(
											Metric.update(issuerRequestAborts, 1),
										);
									throw new Denied(408, "request_deadline");
								}
								// What every later authorization sees, as it stands now. A
								// static credential is read again from the store each time;
								// an issuer identity is asked its live decision again
								// first, outside the admission lock, so a decision refused
								// or unavailable by then ends the request exactly as a
								// revoked static credential does.
								current = async () => {
									const live =
										typeof credential === "string" || credential.failure
											? credential
											: await issuer.admit(raw, orgHeader, abort.signal);
									abort.signal.throwIfAborted();
									return live;
								};
							}
							if (url.pathname === "/mcp") {
								// Org comes from the authenticated credential. An issuer
								// token's org is the one x-stellarc-org selected and the
								// live decision authorized; a static credential carries
								// its own org and ignores that header.
								const decision = await store.authorize(
									credential,
									undefined,
									"mcp:status",
									requestId,
									span.traceId,
									delegation,
									false,
								);
								if (typeof credential === "string")
									countFor(seat, `principal:${decision.principal.id}`);
								org = decision.principal.org;
								if (typeof org !== "string")
									throw new Denied(403, "org_required");
								if (request.method !== "POST" && request.method !== "DELETE")
									throw new Denied(405, "method_not_allowed");
								const payload =
									request.method === "POST"
										? await body(request, abort.signal, seat)
										: undefined;
								const readableOperationScopes = new Set<string>(
									delegation
										? []
										: integrations
												.filter((entry) => entry.org === org)
												.flatMap(operationsOf)
												.filter((operation) =>
													decision.principal.permissions.includes(
														operation.scope,
													),
												)
												.map((operation) => operation.scope),
								);
								const canReadOperation = (scope: string) =>
									readableOperationScopes.has(scope);
								const mcpRuns = new Set<string>();
								const forwardedHeaders = new Headers(request.headers);
								if (payload === undefined)
									forwardedHeaders.delete("content-length");
								const forwarded = new Request(`${origin}/mcp`, {
									method: request.method,
									headers: forwardedHeaders,
									...(payload === undefined
										? {}
										: { body: JSON.stringify(payload) }),
									signal: abort.signal,
								});
								const response = await mcp.handler(forwarded, {
									requestId,
									trace: span.traceId,
									// An issuer identity is asked its live decision again.
									credential: current,
									caller:
										typeof credential === "string"
											? `principal:${decision.principal.id}`
											: `person:${credential.subject}`,
									actor: decision.principal.id,
									subject: decision.subject,
									org,
									delegation,
									signal: abort.signal,
									finish: settle,
									canReadOperation,
									recheck: async (scope) => {
										if (!canReadOperation(scope))
											throw new Denied(403, "scope_denied");
										const check = store
											.authorize(
												await current(),
												org,
												scope,
												requestId,
												span.traceId,
												undefined,
												false,
											)
											.then(() => {});
										authorities.add(check);
										try {
											await check;
										} finally {
											authorities.delete(check);
										}
									},
									authorize: async (scope = "mcp:status") => {
										if (scope !== "mcp:status" && !canReadOperation(scope))
											throw new Denied(403, "scope_denied");
										const admitted = await store.authorize(
											await current(),
											org as string,
											scope,
											requestId,
											span.traceId,
											delegation,
											true,
										);
										const id = admitted.runId;
										mcpRuns.add(id as string);
										if (abort.signal.aborted) {
											await settle(id as string, "cancelled");
											throw new Denied(499, "cancelled");
										}
										return admitted;
									},
								});
								// A tool that did not settle its own run (disconnect) is cancelled.
								if (abort.signal.aborted)
									await Promise.allSettled(
										[...mcpRuns].map((id) => settle(id, "cancelled")),
									);
								return response;
							}
							if (!models && request.method !== "POST")
								throw new Denied(404, "not_found");
							const isRecord = (
								value: unknown,
							): value is Record<string, unknown> =>
								!!value && typeof value === "object" && !Array.isArray(value);
							let data: Record<string, unknown> = {};
							let chatVisible = !chatShares && !adapterConfig;
							let messagesVisible = false;
							const adapterAliases = new Set<string>();
							const { principal: caller } = await store.authorize(
								credential,
								org,
								"llm:stream",
								requestId,
								span.traceId,
								delegation,
								false,
								models && (chatShares || messagesShares || adapterStates.length)
									? async (run, actor) => {
											if (chatShares)
												chatVisible = await chatShares.check(run, actor);
											if (messagesShares)
												messagesVisible = await messagesShares.check(
													run,
													actor,
												);
											for (const state of adapterStates)
												if (
													state.binding.org === actor.org &&
													(await state.shares.check(run, actor))
												)
													adapterAliases.add(state.item.alias);
											return true;
										}
									: undefined,
							);
							if (typeof credential === "string")
								countFor(seat, `principal:${caller.id}`);
							const llmOrg = caller.org;
							if (models)
								return Response.json(
									catalog({
										chat: chatVisible,
										messages: messagesVisible,
										adapterAliases,
									}),
									{ headers: { ...headers, "x-request-id": requestId } },
								);
							// Authenticated (admit=false, no run or spend) before buffering;
							// still validated before admission so a bad request spends nothing.
							// Messages bodies may be 32 MiB; see bodyBudget for the memory bound.
							const candidate: unknown = await body(
								request,
								abort.signal,
								seat,
								messages || adapterChatPath(url.pathname)
									? 32 * 1024 * 1024
									: 64 * 1024,
							);
							if (messagesCreate) {
								if (
									!isRecord(candidate) ||
									candidate.model !== messagesModelAlias ||
									!Array.isArray(candidate.messages) ||
									!Number.isSafeInteger(candidate.max_tokens) ||
									Number(candidate.max_tokens) < 1 ||
									(candidate.stream !== undefined &&
										typeof candidate.stream !== "boolean")
								)
									throw new Denied(400, "invalid_request");
							} else if (countTokens) {
								if (
									!isRecord(candidate) ||
									candidate.model !== messagesModelAlias ||
									!Array.isArray(candidate.messages)
								)
									throw new Denied(400, "invalid_request");
							} else if (adapterConfig) {
								if (
									!isRecord(candidate) ||
									typeof candidate.model !== "string" ||
									(candidate.stream !== undefined &&
										typeof candidate.stream !== "boolean")
								)
									throw new Denied(400, "invalid_request");
							} else if (
								!isRecord(candidate) ||
								(!providerUrl && candidate.stream !== true) ||
								candidate.model !== modelAlias
							)
								throw new Denied(400, "stream_model_required");
							data = candidate;
							let plan:
								| ReturnType<typeof prepareProviderRequest>
								| ReturnType<typeof bindAdapterRequestCredentials>
								| undefined;
							let preparedAdapterRequest:
								| ReturnType<typeof prepareAdapterRequest>
								| undefined;
							let adapterState: (typeof adapterStates)[number] | undefined;
							if (messagesCreate) {
								if (!messagesRoute) throw new Denied(404, "not_found");
								plan = prepareProviderRequest(
									[messagesRoute],
									"/v1/messages",
									data,
									(handle) =>
										handle === "anthropic-key"
											? messagesProviderSecret
											: undefined,
								);
							} else if (countTokens) {
								if (!messagesRoute) throw new Denied(404, "not_found");
								plan = prepareMessagesCountTokensRequest(
									messagesRoute,
									data,
									(handle) =>
										handle === "anthropic-key"
											? messagesProviderSecret
											: undefined,
								);
							} else if (adapterConfig && chat) {
								preparedAdapterRequest = prepareAdapterRequest(
									adapterConfig,
									"/v1/chat/completions",
									data,
									llmOrg,
								);
								adapterState = adapterStates.find(
									(state) =>
										state.item.alias === preparedAdapterRequest?.route.alias &&
										state.binding.connection ===
											preparedAdapterRequest.binding.connection &&
										state.wire === "chat",
								);
								if (!adapterState) throw new Denied(503, "unavailable");
							} else if (providerUrl) {
								plan = prepareProviderRequest(
									shareRoute ? [shareRoute] : providerRoutes(),
									"/v1/chat/completions",
									data,
									(handle) =>
										handle === "glm-key" ? providerSecret : undefined,
								);
							}
							if (countTokens) {
								if (!plan || !messagesShares)
									throw new Denied(503, "unavailable");
								try {
									await store.authorize(
										await current(),
										llmOrg,
										"llm:stream",
										requestId,
										span.traceId,
										delegation,
										false,
										messagesShares.inspect,
										countTokensAdmission,
									);
								} catch (error) {
									if (
										error instanceof Denied &&
										error.reason === "count_rate_limited"
									)
										throw new RetryDenied(
											error.status,
											error.reason,
											String(countTokensAdmission.windowSeconds),
										);
									throw error;
								}
								await runtime.runPromise(
									Metric.update(
										Metric.counter("stellarc_gateway_requests_total"),
										1,
									),
								);
								const upstream = await fetch(plan.endpoint, {
									method: "POST",
									redirect: plan.redirect,
									signal: abort.signal,
									headers: plan.headers,
									body: JSON.stringify(plan.body),
								});
								const result = await providerCountTokensResponse(
									upstream,
									abort.signal,
								);
								abort.signal.throwIfAborted();
								for (const [key, value] of Object.entries({
									...headers,
									"x-request-id": requestId,
									"x-trace-id": span.traceId,
									"x-stellarc-provider": "configured",
								}))
									result.headers.set(key, value);
								return result;
							}
							const routeShares =
								adapterState?.shares ??
								(messagesCreate ? messagesShares : chatShares);
							const admitted = await store.authorize(
								await current(),
								llmOrg,
								"llm:stream",
								requestId,
								span.traceId,
								delegation,
								true,
								routeShares?.reserve,
							);
							runId = admitted.runId;
							if (admitted.runId === undefined)
								throw new Denied(503, "unavailable");
							const callRunId = admitted.runId;
							const finishCall = (
								outcome: "completed" | "cancelled" | "failed",
							) => settle(callRunId, outcome);
							finishModelCall = finishCall;
							const share = admitted.modelShare?.share;
							const callAbort = new AbortController();
							const propagateAbort = () => callAbort.abort(abort.signal.reason);
							abort.signal.addEventListener("abort", propagateAbort, {
								once: true,
							});
							if (abort.signal.aborted) propagateAbort();
							const cancelled = () => {
								void finishCall("cancelled").catch(() => {});
							};
							abort.signal.addEventListener("abort", cancelled, { once: true });
							if (abort.signal.aborted) cancelled();
							const cleanupCall = () => {
								abort.signal.removeEventListener("abort", propagateAbort);
								abort.signal.removeEventListener("abort", cancelled);
								if (finishModelCall === finishCall) finishModelCall = undefined;
								if (cleanupModelCall === cleanupCall)
									cleanupModelCall = undefined;
							};
							cleanupModelCall = cleanupCall;
							if (abort.signal.aborted)
								throw callAbort.signal.reason instanceof Denied
									? callAbort.signal.reason
									: new Denied(499, "cancelled");
							await runtime.runPromise(
								Metric.update(
									Metric.counter("stellarc_gateway_requests_total"),
									1,
								),
							);
							const authorize = async () => {
								callAbort.signal.throwIfAborted();
								// DB statement/lock/acquire bounds belong to the pool; do not
								// abandon raced authorization work against a closing pool.
								const work = store
									.authorize(
										await current(),
										llmOrg,
										"llm:stream",
										requestId,
										span.traceId,
										delegation,
										false,
										routeShares
											? async (run, actor) =>
													!!share && routeShares.check(run, actor, share)
											: undefined,
									)
									.then(() => {});
								authorities.add(work);
								try {
									await work;
								} finally {
									authorities.delete(work);
								}
								callAbort.signal.throwIfAborted();
							};
							let response: Response;
							if (preparedAdapterRequest) {
								await authorize();
								plan = bindAdapterRequestCredentials(
									preparedAdapterRequest,
									(secretRef) => env[secretRef],
								);
							} else if (plan) await authorize();
							if (plan) {
								response = await fetch(plan.endpoint, {
									method: "POST",
									redirect: plan.redirect,
									signal: callAbort.signal,
									headers: plan.headers,
									body: JSON.stringify(plan.body),
								});
							} else {
								let chunk = 0;
								response = new Response(
									new ReadableStream<Uint8Array>(
										{
											pull(c) {
												if (chunk === 3) {
													c.enqueue(
														new TextEncoder().encode("data: [DONE]\n\n"),
													);
													c.close();
													return;
												}
												c.enqueue(
													new TextEncoder().encode(
														`data: ${JSON.stringify({ id: requestId, object: "chat.completion.chunk", model: "local-fixture", choices: [{ index: 0, delta: { content: `fixture-${++chunk} ` }, finish_reason: null }], fixture: true })}\n\n`,
													),
												);
											},
										},
										{ highWaterMark: 0 },
									),
									{ headers: { "content-type": "text/event-stream" } },
								);
							}
							if (callAbort.signal.aborted) {
								void response.body?.cancel().catch(() => {});
								throw callAbort.signal.reason instanceof Denied
									? callAbort.signal.reason
									: new Denied(499, "cancelled");
							}
							const result = await providerResponse(
								response,
								messagesCreate ? "messages" : "chat",
								data.stream === true,
								{
									signal: callAbort.signal,
									authorize,
									finish: finishCall,
									abort: () => callAbort.abort(),
									settled: () => {
										cleanupCall();
										release();
										if (data.stream === true) endRequestSpan();
									},
									structuredErrors: adapterState !== undefined,
									...(adapterState
										? {
												classifyQuota: adapterState.adapter.quota.classifyQuota,
												now: quotaNow ?? (() => Date.now()),
												rewriteModel: {
													from: String(plan?.body.model ?? ""),
													to: String(data.model),
													unconditional: true,
												},
											}
										: {}),
									...(messagesCreate &&
									messagesProviderModel &&
									messagesModelAlias
										? {
												rewriteModel: {
													from: messagesProviderModel,
													to: messagesModelAlias,
												},
											}
										: {}),
								},
							);
							transferred = data.stream === true;
							for (const [key, value] of Object.entries({
								...headers,
								"x-request-id": requestId,
								"x-stellarc-run-id": runId as string,
								"x-trace-id": span.traceId,
								"x-stellarc-provider": plan ? "configured" : "local-fixture",
							}))
								result.headers.set(key, value);
							return result;
						}),
						catch: (error) => {
							if (error instanceof Denied) return error;
							if (abort.signal.aborted && abort.signal.reason instanceof Denied)
								return abort.signal.reason;
							if (
								nativeMessagesPath(url.pathname) &&
								error instanceof ProviderRoutingError
							) {
								if (error.reason === "upstream_failure")
									return new RetryDenied(
										error.status,
										error.reason,
										error.retryAfter,
									);
								return new Denied(error.status, error.reason);
							}
							if (
								adapterChatPath(url.pathname) &&
								error instanceof ProviderRoutingError
							) {
								if (error.reason === "quota_exhausted" && error.quota)
									return new QuotaDenied(
										error.retryAfter,
										error.quota.resetAt,
										error.quota.scope,
									);
								if (error.reason === "upstream_failure")
									return new RetryDenied(
										error.status,
										error.reason,
										error.retryAfter,
									);
								return new Denied(error.status, error.reason);
							}
							if (
								error instanceof ProviderRoutingError &&
								[
									"invalid_request",
									"provider_invalid_completion",
									"provider_invalid_json",
								].includes(error.reason)
							)
								return new Denied(error.status, error.reason);
							return new Denied(503, "unavailable");
						},
					}).pipe(
						Effect.catch((error) =>
							Effect.tryPromise({
								try: async () => {
									await (finishModelCall ?? finish)(
										abort.signal.aborted ? "cancelled" : "failed",
									);
									// Being full is no denial: like every such 429, it writes
									// no audit row.
									if (
										url.pathname.startsWith("/manage/") &&
										error.reason !== "caller_capacity"
									)
										await store.securityEvent(
											"management.deny",
											"anonymous",
											requestId,
											span.traceId,
										);
									return errorResponse(url.pathname, error, headers, requestId);
								},
								catch: () => new Denied(503, "audit_unavailable"),
							}).pipe(
								Effect.catch(() =>
									Effect.succeed(
										errorResponse(
											url.pathname,
											new Denied(503, "audit_unavailable"),
											headers,
											requestId,
										),
									),
								),
							),
						),
						Effect.tap((response) =>
							Effect.annotateCurrentSpan(
								"http.response.status_code",
								response.status,
							),
						),
					);
				}).pipe(
					Effect.withSpanScoped("stellarc.gateway.request", {
						kind: "server",
						...(parent ? { parent } : {}),
					}),
					Scope.provide(requestScope),
				),
			);
		} catch (error) {
			return errorResponse(
				url.pathname,
				error instanceof Denied ? error : new Denied(503, "unavailable"),
				headers,
				requestId,
			);
		} finally {
			if (!transferred) {
				cleanupModelCall?.();
				release();
				endRequestSpan();
			}
		}
	}
	return {
		handler,
		store,
		modelShares: chatShares,
		messagesModelShares: messagesShares,
		/** Diagnostic accessor (resolveCredential/link for the fixture; the
		 * check polls the shipped maintenance loop, never calls reap directly). */
		connections,
		stellarcAuth,
		/** Diagnostic accessor (the fixture reads the counter). */
		issuerRequestAborts: () =>
			// The registry is shared, so this reads the same counter after
			// shutdown ended the runtime.
			Effect.runSync(Metric.value(issuerRequestAborts)),
		async dispose() {
			stopping = true;
			for (const c of controllers) c.abort();
			await Promise.allSettled([...requests]);
			await Promise.allSettled([...authorities]);
			await auth.drain();
			await mcp.dispose();
			const outcomes = await Promise.allSettled([...finalizers]);
			if (outcomes.some((result) => result.status === "rejected"))
				await runtime.runPromise(
					Effect.logError("shutdown terminal audit unavailable"),
				);
			await admissionRuntime.dispose();
			await runtime.dispose();
			await sql.end();
			await pool.end();
			void exportLoop;
		},
	};
}
if (import.meta.main) {
	const app = await gatewayApp();
	const gatewayOrigin = process.env.GATEWAY_ORIGIN;
	if (typeof gatewayOrigin !== "string")
		throw new Error("GATEWAY_ORIGIN required");
	const origin = new URL(gatewayOrigin);
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: Number(process.env.GATEWAY_PORT ?? 1438),
		idleTimeout: 45,
		fetch: (request) => {
			// Only the loopback ingress may translate HTTP transport to the pinned HTTPS
			// application origin. Forwarded identity/origin headers have no authority.
			if (request.headers.get("host") !== origin.host)
				return new Response("wrong host", { status: 400 });
			const url = new URL(request.url);
			return app.handler(
				new Request(origin.origin + url.pathname + url.search, request),
			);
		},
	});
	const stop = async () => {
		server.stop(true);
		await app.dispose();
		process.exit(0);
	};
	process.on("SIGTERM", () => void stop());
	process.on("SIGINT", () => void stop());
}
