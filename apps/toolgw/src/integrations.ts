import { createHash } from "node:crypto";
import type { McpSchema } from "effect/ai";
import { Denied } from "../../../packages/core-auth/src/store";
import { buildSendRaw, validateSend } from "./gmail-mime";
import {
	integrationRegistry,
	invokeIntegrationFunction,
	type RegisteredIntegration,
} from "./integration-registry";
import type {
	ApiOperation,
	ApiRequestOperation,
	ConnectionBinding,
	MirroredMcpOperation,
} from "./integration-types";
import {
	type CredentialContext,
	canonicalJson,
	type OperationPlan,
	operationPreparer,
} from "./openapi-operation";
import {
	connectRemoteMcp,
	mirroredMcpJson,
	mirroredMcpToolDigest,
} from "./remote-mcp";
import type { UpstreamConnections } from "./upstream-connections";

// Checked-in, reviewed definitions are the only dispatch inputs. Discovery
// providers may propose entries but never write or activate this registry.
const found = integrationRegistry.find(
	(candidate) => candidate.definition.id === "resend",
);
if (!found) throw new Error("invalid_config:integration_missing");
const registration: RegisteredIntegration = found;
const transport = registration.definition.transport;
if (transport.kind !== "api" || transport.endpoint.mode !== "fixed")
	throw new Error("invalid_config:integration_transport");

const endpoint = Object.freeze({
	kind: "api" as const,
	origin: transport.endpoint.origin,
	credentialHeader: "authorization" as const,
});
const credentialHandle = "resend";
const digestText = (text: string) =>
	createHash("sha256").update(text).digest("hex");
const planOf = (operation: ApiOperation): OperationPlan =>
	Object.freeze({
		revision: registration.definitionRevision,
		endpoint: endpoint.origin,
		method: operation.method,
		pathTemplate: operation.pathTemplate,
		...(operation.path ? { path: Object.freeze({ ...operation.path }) } : {}),
		...(operation.query
			? { query: Object.freeze({ ...operation.query }) }
			: {}),
		...(operation.body ? { body: operation.body } : {}),
		credential: Object.freeze({
			handle: credentialHandle,
			header: endpoint.credentialHeader,
		}),
		effectClass: operation.effectClass,
		mayRequireApproval: operation.approval !== undefined,
	} satisfies OperationPlan);
// The registry is static, so every plan is built once here and shared.
const plans: ReadonlyMap<string, OperationPlan> = Object.freeze(
	new Map(
		registration.definition.operations.flatMap((operation) =>
			operation.kind === "api"
				? [
						[
							`${registration.definition.id}.${operation.name}`,
							planOf(operation),
						] as const,
					]
				: [],
		),
	),
);

type ConfiguredOperationBase = Readonly<{
	key: string;
	integrationId: string;
	operation: string;
	title: string;
	description: string;
	scope: string;
	revision: string;
	registration: RegisteredIntegration;
}>;

export type ConfiguredApiIntegrationOperation = ConfiguredOperationBase &
	Readonly<{
		plan: OperationPlan;
		definition: ApiOperation | ApiRequestOperation;
		mirrored?: undefined;
		/** Dynamic transport validation that must complete before approval or
		 * authority work. Returns false for the operation's one invalid-input
		 * answer; it never resolves credentials or contacts the upstream. */
		validateTransportInput?: (input: unknown) => boolean;
	}>;

export type MirroredMcpRuntime = Readonly<{
	available: () => boolean;
	call: (
		input: unknown,
		signal: AbortSignal,
		beforeDispatch: () => Promise<void>,
	) => Promise<unknown>;
}>;

export type ConfiguredMcpIntegrationOperation = ConfiguredOperationBase &
	Readonly<{
		plan?: undefined;
		definition: MirroredMcpOperation;
		mirrored: MirroredMcpRuntime;
	}>;

export type ConfiguredIntegrationOperation =
	| ConfiguredApiIntegrationOperation
	| ConfiguredMcpIntegrationOperation;

export function configuredIntegration(env: Record<string, string | undefined>) {
	const org = env.GATEWAY_RESEND_ORG;
	const connection = env.GATEWAY_RESEND_CONNECTION;
	const secret = env.GATEWAY_RESEND_SECRET;
	if (org === undefined && connection === undefined && secret === undefined)
		return undefined;
	if (
		!org ||
		!/^[a-z0-9-]{1,64}$/.test(org) ||
		!connection ||
		!/^[a-z0-9-]{1,64}$/.test(connection) ||
		!secret ||
		!/^[\x21-\x7e]{1,4096}$/.test(secret)
	) {
		throw new Error("Invalid Resend integration configuration");
	}
	const binding: ConnectionBinding = Object.freeze({
		org,
		connectionId: connection,
		integrationId: registration.definition.id,
		endpoint,
		credentialHandle,
	});
	const bindingDigest = digestText(
		canonicalJson([
			binding.org,
			binding.connectionId,
			binding.integrationId,
			binding.endpoint,
			binding.credentialHandle,
			binding.fixtureLoopback ?? false,
		]),
	);
	const operations = Object.freeze(
		registration.definition.operations.map(
			(definition): ConfiguredApiIntegrationOperation => {
				if (definition.kind !== "api")
					throw new Error("Invalid Resend integration configuration");
				const key = `${binding.integrationId}.${definition.name}`;
				const operationDigest = digestText(
					canonicalJson([
						binding.org,
						binding.connectionId,
						binding.integrationId,
						definition.name,
						bindingDigest,
					]),
				);
				// A registered API transport only carries API operations, so the
				// plan exists; a missing one is a configuration fault, never a fallback.
				const plan = plans.get(key);
				if (!plan) throw new Error("Invalid Resend integration configuration");
				return Object.freeze({
					key,
					integrationId: binding.integrationId,
					operation: definition.name,
					title: definition.title,
					description: definition.description,
					scope: `mcp:${registration.definitionRevision}:${operationDigest}`,
					revision: registration.definitionRevision,
					plan,
					registration,
					definition,
				}) satisfies ConfiguredApiIntegrationOperation;
			},
		),
	);
	const first = operations[0];
	if (!first) throw new Error("Invalid Resend integration configuration");
	return Object.freeze({
		org,
		operations,
		scope: first.scope,
		plan: first.plan,
		resolveCredential: async (handle: string) =>
			handle === credentialHandle ? `Bearer ${secret}` : "",
	});
}

export type ConfiguredMirroredMcpIntegration = Readonly<{
	org: string;
	connection: string;
	operations: readonly ConfiguredMcpIntegrationOperation[];
	resolveCredential: (handle: string) => Promise<string>;
	refresh: (
		signal?: AbortSignal,
		options?: { force?: boolean; callerKey?: string },
	) => Promise<void>;
	dispose: () => Promise<void>;
}>;

export type ConfiguredIntegration =
	| NonNullable<ReturnType<typeof configuredIntegration>>
	| NonNullable<ReturnType<typeof configuredWriteFixture>>
	| NonNullable<ReturnType<typeof configuredCloudflare>>
	| NonNullable<ReturnType<typeof configuredGmail>>
	| ConfiguredMirroredMcpIntegration;

// Non-production approval fixture binding. Registered only when explicitly
// configured; its endpoint is the operator's test sink, never a provider.
// `GATEWAY_WRITE_FIXTURE_LOOPBACK=1` allows an http loopback sink for checks.
export function configuredWriteFixture(
	env: Record<string, string | undefined>,
) {
	const names = [
		"GATEWAY_WRITE_FIXTURE_ORG",
		"GATEWAY_WRITE_FIXTURE_CONNECTION",
		"GATEWAY_WRITE_FIXTURE_SINK",
		"GATEWAY_WRITE_FIXTURE_SECRET",
	] as const;
	if (names.every((name) => env[name] === undefined)) return undefined;
	const [org, connection, sink, secret] = names.map((name) => env[name]);
	const loopback = env.GATEWAY_WRITE_FIXTURE_LOOPBACK === "1";
	if (
		!org ||
		!/^[a-z0-9-]{1,64}$/.test(org) ||
		!connection ||
		!/^[a-z0-9-]{1,64}$/.test(connection) ||
		!sink ||
		!secret ||
		!/^[\x21-\x7e]{1,4096}$/.test(secret)
	)
		throw new Error("Invalid write fixture configuration");
	const found = integrationRegistry.find(
		(candidate) => candidate.definition.id === "write_fixture",
	);
	if (!found) throw new Error("invalid_config:integration_missing");
	const registration: RegisteredIntegration = found;
	const handle = "write_fixture";
	const binding: ConnectionBinding = Object.freeze({
		org,
		connectionId: connection,
		integrationId: registration.definition.id,
		endpoint: Object.freeze({
			kind: "api" as const,
			origin: sink,
			credentialHeader: "authorization" as const,
		}),
		credentialHandle: handle,
		...(loopback ? { fixtureLoopback: true as const } : {}),
	});
	const bindingDigest = digestText(
		canonicalJson([
			binding.org,
			binding.connectionId,
			binding.integrationId,
			binding.endpoint,
			binding.credentialHandle,
			binding.fixtureLoopback ?? false,
		]),
	);
	const operations = Object.freeze(
		registration.definition.operations.map(
			(definition): ConfiguredApiIntegrationOperation => {
				if (definition.kind !== "api")
					throw new Error("Invalid write fixture configuration");
				const operationDigest = digestText(
					canonicalJson([
						org,
						connection,
						binding.integrationId,
						definition.name,
						bindingDigest,
					]),
				);
				const plan: OperationPlan = Object.freeze({
					revision: registration.definitionRevision,
					endpoint: sink,
					...(loopback ? { fixtureLoopback: true } : {}),
					method: definition.method,
					pathTemplate: definition.pathTemplate,
					...(definition.path
						? { path: Object.freeze({ ...definition.path }) }
						: {}),
					...(definition.query
						? { query: Object.freeze({ ...definition.query }) }
						: {}),
					...(definition.body ? { body: definition.body } : {}),
					credential: Object.freeze({
						handle,
						header: "authorization" as const,
					}),
					effectClass: definition.effectClass,
					mayRequireApproval: definition.approval !== undefined,
				});
				return Object.freeze({
					key: `${binding.integrationId}.${definition.name}`,
					integrationId: binding.integrationId,
					operation: definition.name,
					title: definition.title,
					description: definition.description,
					scope: `mcp:${registration.definitionRevision}:${operationDigest}`,
					revision: registration.definitionRevision,
					plan,
					registration,
					definition,
				}) satisfies ConfiguredApiIntegrationOperation;
			},
		),
	);
	const first = operations[0];
	if (!first) throw new Error("Invalid write fixture configuration");
	return Object.freeze({
		org,
		connection,
		operations,
		scope: first.scope,
		plan: first.plan,
		resolveCredential: async (credentialHandle: string) =>
			credentialHandle === handle ? `Bearer ${secret}` : "",
	});
}

export const cloudflareOperationBounds = Object.freeze({
	// PR484-R1-6: kept byte-equal to mcpGateway's executor bounds in mcp.ts —
	// change both together.
	requestBytes: 8192,
	responseBytes: 65536,
	timeoutMillis: 5000,
});

// Cloudflare's production destination is fixed in the checked-in definition.
// A loopback origin is accepted only with the explicit fixture flag so checks
// can stand a local Bun server in for api.cloudflare.com without making the
// destination caller-controlled or silently configurable in production.
export function configuredCloudflare(env: Record<string, string | undefined>) {
	const names = [
		"GATEWAY_CLOUDFLARE_ORG",
		"GATEWAY_CLOUDFLARE_CONNECTION",
		"GATEWAY_CLOUDFLARE_TOKEN",
	] as const;
	if (
		names.every((name) => env[name] === undefined) &&
		env.GATEWAY_CLOUDFLARE_ORIGIN === undefined
	)
		return undefined;
	const [org, connection, token] = names.map((name) => env[name]);
	const found = integrationRegistry.find(
		(candidate) => candidate.definition.id === "cloudflare",
	);
	if (!found) throw new Error("invalid_config:integration_missing");
	const registration: RegisteredIntegration = found;
	const transport = registration.definition.transport;
	if (transport.kind !== "api" || transport.endpoint.mode !== "fixed")
		throw new Error("Invalid Cloudflare integration configuration");
	const configuredOrigin =
		env.GATEWAY_CLOUDFLARE_ORIGIN ?? transport.endpoint.origin;
	let endpointUrl: URL | undefined;
	try {
		endpointUrl = new URL(configuredOrigin);
	} catch {
		endpointUrl = undefined;
	}
	if (
		!org ||
		!/^[a-z0-9-]{1,64}$/.test(org) ||
		!connection ||
		!/^[a-z0-9-]{1,64}$/.test(connection) ||
		!token ||
		!/^[\x21-\x7e]{1,4096}$/.test(token) ||
		!endpointUrl ||
		endpointUrl.username ||
		endpointUrl.password ||
		endpointUrl.pathname !== "/" ||
		endpointUrl.search ||
		endpointUrl.hash
	)
		throw new Error("Invalid Cloudflare integration configuration");
	const loopback =
		endpointUrl.protocol === "http:" &&
		["127.0.0.1", "[::1]"].includes(endpointUrl.hostname);
	if (loopback && env.GATEWAY_CLOUDFLARE_LOOPBACK !== "1")
		throw new Error("Invalid Cloudflare integration configuration");
	if (!loopback && endpointUrl.origin !== transport.endpoint.origin)
		throw new Error("Invalid Cloudflare integration configuration");
	const handle = "cloudflare";
	const endpoint = Object.freeze({
		kind: "api" as const,
		origin: endpointUrl.origin,
		credentialHeader: "authorization" as const,
	});
	const binding: ConnectionBinding = Object.freeze({
		org,
		connectionId: connection,
		integrationId: registration.definition.id,
		endpoint,
		credentialHandle: handle,
		...(loopback ? { fixtureLoopback: true as const } : {}),
	});
	const bindingDigest = digestText(
		canonicalJson([
			binding.org,
			binding.connectionId,
			binding.integrationId,
			binding.endpoint,
			binding.credentialHandle,
			binding.fixtureLoopback ?? false,
		]),
	);
	const operations = Object.freeze(
		registration.definition.operations.map(
			(definition): ConfiguredApiIntegrationOperation => {
				if (definition.kind !== "api-request")
					throw new Error("Invalid Cloudflare integration configuration");
				const key = `${binding.integrationId}.${definition.name}`;
				const operationDigest = digestText(
					canonicalJson([
						binding.org,
						binding.connectionId,
						binding.integrationId,
						definition.name,
						bindingDigest,
					]),
				);
				const plan: OperationPlan = Object.freeze({
					revision: registration.definitionRevision,
					endpoint: endpoint.origin,
					...(loopback ? { fixtureLoopback: true } : {}),
					requestMode: "cloudflare",
					basePath: definition.basePath,
					methods: Object.freeze([...definition.methods]),
					accountIds: Object.freeze([...definition.accountIds]),
					credential: Object.freeze({
						handle,
						header: "authorization" as const,
					}),
					effectClass: definition.effectClass,
					mayRequireApproval: definition.approval !== undefined,
				});
				const prepare = operationPreparer(
					{ [key]: plan },
					cloudflareOperationBounds,
				);
				return Object.freeze({
					key,
					integrationId: binding.integrationId,
					operation: definition.name,
					title: definition.title,
					description: definition.description,
					scope: `mcp:${registration.definitionRevision}:${operationDigest}`,
					revision: registration.definitionRevision,
					plan,
					registration,
					definition,
					validateTransportInput: (input) =>
						prepare(key, input).kind === "prepared",
				}) satisfies ConfiguredApiIntegrationOperation;
			},
		),
	);
	return Object.freeze({
		org,
		connection,
		operations,
		resolveCredential: async (credentialHandle: string) =>
			credentialHandle === handle ? `Bearer ${token}` : "",
	});
}

export const gmailOperationBounds = Object.freeze({
	requestBytes: 8192,
	responseBytes: 65536,
	timeoutMillis: 5000,
});

// Gmail (S6): one agent-owned mailbox per caller, resolved server-side from
// the authenticated subject. There is no static secret here: the credential
// resolver reads the caller's own connection row, so a caller with no
// connection (and any delegated caller) resolves to nothing and never
// dispatches. `attach` is called once the store exists (the store needs this
// binding's operation scopes first).
export function configuredGmail(env: Record<string, string | undefined>) {
	const names = [
		"GATEWAY_GMAIL_ORG",
		"GATEWAY_GMAIL_CONNECTION",
		"GATEWAY_GMAIL_ORIGIN",
	] as const;
	if (names.every((name) => env[name] === undefined)) return undefined;
	const [org, connection, configuredOrigin] = names.map((name) => env[name]);
	const found = integrationRegistry.find(
		(candidate) => candidate.definition.id === "gmail",
	);
	if (!found) throw new Error("invalid_config:integration_missing");
	const registration: RegisteredIntegration = found;
	const transport = registration.definition.transport;
	if (transport.kind !== "api" || transport.endpoint.mode !== "fixed")
		throw new Error("Invalid Gmail integration configuration");
	let endpointUrl: URL | undefined;
	try {
		endpointUrl = new URL(configuredOrigin ?? transport.endpoint.origin);
	} catch {
		endpointUrl = undefined;
	}
	if (
		!org ||
		!/^[a-z0-9-]{1,64}$/.test(org) ||
		!connection ||
		!/^[a-z0-9-]{1,64}$/.test(connection) ||
		!endpointUrl ||
		endpointUrl.username ||
		endpointUrl.password ||
		endpointUrl.pathname !== "/" ||
		endpointUrl.search ||
		endpointUrl.hash
	)
		throw new Error("Invalid Gmail integration configuration");
	const loopback =
		endpointUrl.protocol === "http:" &&
		["127.0.0.1", "[::1]"].includes(endpointUrl.hostname);
	if (loopback && env.GATEWAY_GMAIL_LOOPBACK !== "1")
		throw new Error("Invalid Gmail integration configuration");
	if (!loopback && endpointUrl.origin !== transport.endpoint.origin)
		throw new Error("Invalid Gmail integration configuration");
	const handle = "gmail";
	const endpoint = Object.freeze({
		kind: "api" as const,
		origin: endpointUrl.origin,
		credentialHeader: "authorization" as const,
	});
	const binding: ConnectionBinding = Object.freeze({
		org,
		connectionId: connection,
		integrationId: registration.definition.id,
		endpoint,
		credentialHandle: handle,
		...(loopback ? { fixtureLoopback: true as const } : {}),
	});
	const bindingDigest = digestText(
		canonicalJson([
			binding.org,
			binding.connectionId,
			binding.integrationId,
			binding.endpoint,
			binding.credentialHandle,
			binding.fixtureLoopback ?? false,
		]),
	);
	let attached: UpstreamConnections | undefined;
	const sendOperation = "send";
	const operations = Object.freeze(
		registration.definition.operations.map(
			(definition): ConfiguredApiIntegrationOperation => {
				if (definition.kind !== "api")
					throw new Error("Invalid Gmail integration configuration");
				const key = `${binding.integrationId}.${definition.name}`;
				const operationDigest = digestText(
					canonicalJson([
						binding.org,
						binding.connectionId,
						binding.integrationId,
						definition.name,
						bindingDigest,
					]),
				);
				const plan: OperationPlan = Object.freeze({
					revision: registration.definitionRevision,
					endpoint: endpoint.origin,
					...(loopback ? { fixtureLoopback: true } : {}),
					method: definition.method,
					pathTemplate: definition.pathTemplate,
					...(definition.path
						? { path: Object.freeze({ ...definition.path }) }
						: {}),
					...(definition.query
						? { query: Object.freeze({ ...definition.query }) }
						: {}),
					...(definition.body ? { body: definition.body } : {}),
					credential: Object.freeze({
						handle,
						header: "authorization" as const,
					}),
					effectClass: definition.effectClass,
					mayRequireApproval: definition.approval !== undefined,
					retryOnUnauthorized: true,
				});
				return Object.freeze({
					key,
					integrationId: binding.integrationId,
					operation: definition.name,
					title: definition.title,
					description: definition.description,
					scope: `mcp:${registration.definitionRevision}:${operationDigest}`,
					revision: registration.definitionRevision,
					plan,
					registration,
					definition,
					// A typed send is validated, size-bounded and header-safe before
					// any approval or authority work.
					...(definition.name === sendOperation
						? {
								validateTransportInput: (input: unknown) =>
									validateSend((input as { body?: unknown } | null)?.body),
							}
						: {}),
				}) satisfies ConfiguredApiIntegrationOperation;
			},
		),
	);
	const asWho = (ctx: CredentialContext | undefined) => {
		if (!ctx) throw new Error("not_connected");
		return ctx;
	};
	return Object.freeze({
		org,
		connection,
		operations,
		attach: (connections: UpstreamConnections) => {
			attached = connections;
		},
		resolveCredential: async (
			credentialHandle: string,
			signal?: AbortSignal,
			ctx?: CredentialContext,
			options?: { refresh: true },
		) =>
			credentialHandle === handle && attached
				? attached.resolveCredential(ctx, options, signal)
				: "",
		/** Approval binding + sender, supplied to the approved write. */
		perUser: Object.freeze({
			link: async (who: CredentialContext) =>
				attached ? attached.link(who) : undefined,
			live: async (
				tx: Parameters<UpstreamConnections["live"]>[0],
				who: CredentialContext,
			) => (attached ? attached.live(tx, who) : undefined),
		}),
		detail: (args: unknown) => {
			const record = (args ?? {}) as {
				body?: Record<string, unknown>;
				path?: { id?: unknown };
			};
			const shown: Record<string, string> = {};
			const list = (name: string) => {
				const value = record.body?.[name];
				if (Array.isArray(value) && value.length > 0)
					shown[name] = value.join(", ").slice(0, 600);
			};
			list("to");
			list("cc");
			list("bcc");
			if (typeof record.path?.id === "string")
				shown.message = record.path.id.slice(0, 128);
			return shown;
		},
		wireBody: async (
			operation: string,
			body: string | undefined,
			ctx?: CredentialContext,
		) => {
			if (!operation.endsWith(`.${sendOperation}`)) return body;
			if (!attached || body === undefined) throw new Error("not_connected");
			return JSON.stringify({
				raw: buildSendRaw(
					JSON.parse(body),
					await attached.mailboxOf(asWho(ctx)),
				),
			});
		},
	});
}

// First mirrored MCP binding. The endpoint and bearer are server-owned
// configuration only; the registered integration contains neither.
export async function configuredVantage(
	env: Record<string, string | undefined>,
): Promise<ConfiguredMirroredMcpIntegration | undefined> {
	const names = [
		"GATEWAY_VANTAGE_ORG",
		"GATEWAY_VANTAGE_CONNECTION",
		"GATEWAY_VANTAGE_URL",
		"GATEWAY_VANTAGE_SECRET",
	] as const;
	if (names.every((name) => env[name] === undefined)) return undefined;
	const [org, connection, upstream, secret] = names.map((name) => env[name]);
	let endpointUrl: URL | undefined;
	try {
		endpointUrl = upstream ? new URL(upstream) : undefined;
	} catch {
		endpointUrl = undefined;
	}
	if (
		!org ||
		!/^[a-z0-9-]{1,64}$/.test(org) ||
		!connection ||
		!/^[a-z0-9-]{1,64}$/.test(connection) ||
		!upstream ||
		!endpointUrl ||
		!secret ||
		!/^[\x21-\x7e]{1,4096}$/.test(secret)
	)
		throw new Error("Invalid Vantage integration configuration");
	const loopback =
		endpointUrl.protocol === "http:" &&
		["127.0.0.1", "localhost", "[::1]"].includes(endpointUrl.hostname);
	if (loopback && env.GATEWAY_VANTAGE_LOOPBACK !== "1")
		throw new Error("Invalid Vantage integration configuration");
	const found = integrationRegistry.find(
		(candidate) => candidate.definition.id === "vantage",
	);
	if (!found) throw new Error("invalid_config:integration_missing");
	const registration: RegisteredIntegration = found;
	if (registration.definition.transport.kind !== "mcp")
		throw new Error("Invalid Vantage integration configuration");
	const handle = "vantage";
	const endpoint = Object.freeze({
		kind: "mcp-streamable-http" as const,
		url: upstream,
		credentialHeader: "authorization",
	});
	const binding: ConnectionBinding = Object.freeze({
		org,
		connectionId: connection,
		integrationId: registration.definition.id,
		endpoint,
		credentialHandle: handle,
		...(loopback ? { fixtureLoopback: true as const } : {}),
	});
	const bindingDigest = digestText(
		canonicalJson([
			binding.org,
			binding.connectionId,
			binding.integrationId,
			binding.endpoint,
			binding.credentialHandle,
			binding.fixtureLoopback ?? false,
		]),
	);
	const credential = `Bearer ${secret}`;
	type Remote = Awaited<ReturnType<typeof connectRemoteMcp>>;
	type RemoteHolder = {
		client: Remote;
		active: number;
		retired: boolean;
		disposeStarted: boolean;
	};
	const connect = () =>
		connectRemoteMcp(
			{ url: upstream, headers: { authorization: credential } },
			{
				messageBytes: 65536,
				contentItems: 32,
				contentChars: 65536,
				timeoutMillis: 5000,
			},
		);
	const holderOf = (client: Remote): RemoteHolder => ({
		client,
		active: 0,
		retired: false,
		disposeStarted: false,
	});
	let current: RemoteHolder;
	try {
		current = holderOf(await connect());
	} catch {
		throw new Error("Invalid Vantage integration configuration");
	}
	const releaseIfIdle = (holder: RemoteHolder) => {
		if (holder.retired && holder.active === 0 && !holder.disposeStarted) {
			holder.disposeStarted = true;
			void holder.client.dispose().catch(() => {});
		}
	};
	const acquireRemote = () => {
		const holder = current;
		holder.active++;
		return holder;
	};
	const releaseRemote = (holder: RemoteHolder) => {
		holder.active--;
		releaseIfIdle(holder);
	};
	let rebuilding: Promise<void> | undefined;
	const rebuildRemote = (failed: unknown) => {
		// Concurrent callers share one rebuild; each individual upstream operation
		// still gets at most one retry, so a down upstream cannot be rebuild-looped.
		// PR481-R1-3: retire only the holder that actually failed — a stale
		// failure from a caller on a client another caller already rebuilt
		// must not retire the healthy current client.
		rebuilding ??= (async () => {
			if (current !== failed) return;
			const replacement = holderOf(await connect());
			const previous = current;
			current = replacement;
			previous.retired = true;
			releaseIfIdle(previous);
		})().finally(() => {
			rebuilding = undefined;
		});
		return rebuilding;
	};
	// PR481-R1-1: a timed-out build is memoized by effect@4.1.7, so without
	// remote_timeout here the operation would stay dead until restart.
	const rebuildable = (error: unknown) =>
		error instanceof Denied &&
		["remote_failure", "remote_http_status", "remote_timeout"].includes(
			error.reason,
		);
	const cancelled = (error: unknown) =>
		error instanceof Denied && error.status === 499;
	// One rebuild per upstream operation: a rebuildable failure rebuilds the
	// client once and retries once, then the typed failure stands. A down
	// upstream therefore costs at most one extra connection attempt per call.
	const MIRRORED_REBUILDS_PER_CALL = 1;
	const remoteCall: <A>(
		work: (remote: Remote) => Promise<A>,
		signal: AbortSignal | undefined,
		replaySafe?: boolean,
	) => Promise<A> = async (work, signal, replaySafe = true) => {
		let failure: unknown;
		let failedHolder: ReturnType<typeof acquireRemote> | undefined;
		for (let attempt = 0; attempt <= MIRRORED_REBUILDS_PER_CALL; attempt++) {
			if (attempt > 0) {
				// PR481-R1-4: the retry replays the upstream call. Safe by
				// default for reads; a mirrored write (effectClass other than
				// "none") must never reach here, or it would be replayed.
				if (!replaySafe) throw failure;
				try {
					await rebuildRemote(failedHolder);
				} catch {
					throw failure;
				}
			}
			const holder = acquireRemote();
			failedHolder = holder;
			try {
				return await work(holder.client);
			} catch (error) {
				failure = error;
				if (!rebuildable(error) || signal?.aborted) throw error;
			} finally {
				releaseRemote(holder);
			}
		}
		throw failure;
	};
	// Availability is per configured connection, never process-global. A
	// transient transport failure may hide a previously verified operation for
	// at most MIRRORED_TRANSIENT_HIDE_MS (1 second); after that ceiling the last
	// verified state is visible again, and dispatch still re-verifies upstream
	// before any tools/call. Caller cancellation never writes this state.
	const MIRRORED_TRANSIENT_HIDE_MS = 1_000;
	const MIRRORED_REFRESH_MIN_INTERVAL_MS = 1_000;
	type Availability = { verified: boolean; transientUntil: number };
	const availability = new Map<string, Availability>();
	const availabilityState = (key: string) => {
		let state = availability.get(key);
		if (!state) {
			state = { verified: false, transientUntil: 0 };
			availability.set(key, state);
		}
		return state;
	};
	const availableNow = (key: string) => {
		const state = availabilityState(key);
		return state.verified && state.transientUntil <= Date.now();
	};
	const setVerified = (key: string, verified: boolean) => {
		const state = availabilityState(key);
		state.verified = verified;
		state.transientUntil = 0;
	};
	const markTransient = (key: string) => {
		const state = availabilityState(key);
		state.transientUntil = Math.max(
			state.transientUntil,
			Date.now() + MIRRORED_TRANSIENT_HIDE_MS,
		);
	};
	const verifiedTool = (
		tools: readonly McpSchema.Tool[],
		definition: MirroredMcpOperation,
	) => {
		const matches = tools.filter(
			(tool) => tool.name === definition.upstreamTool,
		);
		if (matches.length !== 1) return undefined;
		try {
			return mirroredMcpToolDigest(matches[0]) === definition.upstreamToolDigest
				? matches[0]
				: undefined;
		} catch {
			return undefined;
		}
	};
	const markAllTransient = () => {
		for (const definition of registration.definition.operations)
			markTransient(`${registration.definition.id}.${definition.name}`);
	};
	const checkedTool = async (
		key: string,
		definition: MirroredMcpOperation,
		signal: AbortSignal,
	) => {
		let tools: readonly McpSchema.Tool[];
		try {
			tools = await remoteCall((remote) => remote.listTools(signal), signal);
		} catch (error) {
			if (!cancelled(error)) markTransient(key);
			throw new Error("remote_unavailable");
		}
		const tool = verifiedTool(tools, definition);
		setVerified(key, tool !== undefined);
		if (!tool) throw new Error("remote_tool_drift");
		return tool;
	};
	const transportArguments = (input: unknown) => {
		let copied: unknown;
		try {
			copied = mirroredMcpJson(input, 8192);
		} catch {
			throw new Error("invalid_arguments");
		}
		if (!copied || typeof copied !== "object" || Array.isArray(copied))
			throw new Error("invalid_arguments");
		return copied as Record<string, unknown>;
	};
	const scanResult = (raw: unknown) => {
		let copied: unknown;
		try {
			copied = mirroredMcpJson(raw, 65536);
		} catch {
			throw new Error("invalid_response");
		}
		const rendered = JSON.stringify(copied);
		const escaped = (value: string) => JSON.stringify(value).slice(1, -1);
		if (
			[secret, credential].some(
				(value) =>
					rendered.includes(value) || rendered.includes(escaped(value)),
			)
		)
			throw new Error("invalid_response");
		return copied;
	};
	const operations = Object.freeze(
		registration.definition.operations.map((definition) => {
			if (definition.kind !== "mcp")
				throw new Error("Invalid Vantage integration configuration");
			const key = `${binding.integrationId}.${definition.name}`;
			const operationDigest = digestText(
				canonicalJson([
					binding.org,
					binding.connectionId,
					binding.integrationId,
					definition.name,
					bindingDigest,
				]),
			);
			availabilityState(key);
			return Object.freeze({
				key,
				integrationId: binding.integrationId,
				operation: definition.name,
				title: definition.title,
				description: definition.description,
				scope: `mcp:${registration.definitionRevision}:${operationDigest}`,
				revision: registration.definitionRevision,
				registration,
				definition,
				mirrored: Object.freeze({
					available: () => availableNow(key),
					call: async (
						input: unknown,
						signal: AbortSignal,
						beforeDispatch: () => Promise<void>,
					) => {
						const tool = await checkedTool(key, definition, signal);
						const args = transportArguments(input);
						await beforeDispatch();
						const raw = await remoteCall(
							(remote) => remote.callTool(tool, args, signal),
							signal,
							// PR481-R1-4: callTool replays the upstream call on
							// retry; only a read-only operation may do that.
							definition.effectClass === "none",
						);
						// PR475-R1-3: an upstream-reported error is a failure even
						// when valid structured data rides along.
						if ((raw as { isError?: unknown })?.isError === true)
							throw new Error("upstream_reported_error");
						return scanResult(raw);
					},
				}),
			}) satisfies ConfiguredMcpIntegrationOperation;
		}),
	);
	const refreshStartedByCaller = new Map<string, number>();
	let refreshInFlight: Promise<void> | undefined;
	const refresh = async (
		signal?: AbortSignal,
		options: { force?: boolean; callerKey?: string } = {},
	) => {
		const now = Date.now();
		// Caller-driven surfacing is bounded per caller on this connection:
		// inside this window one caller cannot make the gateway refresh-loop the
		// upstream. Dispatch-time checkedTool stays uncached, so the drift-refusal
		// guarantee is unchanged.
		const callerKey = options.callerKey ?? "";
		if (
			options.force !== true &&
			now - (refreshStartedByCaller.get(callerKey) ?? 0) <
				MIRRORED_REFRESH_MIN_INTERVAL_MS
		)
			return;
		if (refreshInFlight) return refreshInFlight;
		// Only entries still inside the window matter; drop the rest so the map
		// is bounded by callers seen in the last window.
		for (const [key, startedAt] of refreshStartedByCaller)
			if (now - startedAt >= MIRRORED_REFRESH_MIN_INTERVAL_MS)
				refreshStartedByCaller.delete(key);
		refreshStartedByCaller.set(callerKey, now);
		refreshInFlight = (async () => {
			let tools: readonly McpSchema.Tool[];
			try {
				tools = await remoteCall((remote) => remote.listTools(signal), signal);
			} catch (error) {
				if (!cancelled(error)) markAllTransient();
				return;
			}
			for (const definition of registration.definition.operations) {
				if (definition.kind !== "mcp") continue;
				setVerified(
					`${registration.definition.id}.${definition.name}`,
					verifiedTool(tools, definition) !== undefined,
				);
			}
		})().finally(() => {
			refreshInFlight = undefined;
		});
		return refreshInFlight;
	};
	// Startup discovery runs once here; surfacing refreshes again before use,
	// and dispatch verifies immediately before the upstream call.
	await refresh(undefined, { force: true });
	return Object.freeze({
		org,
		connection,
		operations,
		resolveCredential: async (credentialHandle: string) =>
			credentialHandle === handle ? credential : "",
		refresh,
		dispose: () => current.client.dispose(),
	});
}

/** Pure response transform, then the public output check. Shared by reads and
 * by the write path, where a failure here is outcome-unknown. */
export function publicOutput(
	operation: ConfiguredIntegrationOperation,
	result: unknown,
) {
	// PR475-R1-3 lives in the mirrored-MCP call wrapper (integrations.ts):
	// an upstream-reported isError is a failure there, before any transform.
	const transformed = operation.definition.transformResponse
		? invokeIntegrationFunction(
				operation.registration,
				operation.operation,
				"transformResponse",
				result,
			)
		: result;
	const parsed = operation.definition.outputSchema.safeParse(transformed);
	if (!parsed.success) throw new Error("invalid_response");
	return parsed.data;
}
