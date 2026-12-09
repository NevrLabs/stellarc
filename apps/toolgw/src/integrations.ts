import { createHash } from "node:crypto";
import {
	integrationRegistry,
	invokeIntegrationFunction,
	type RegisteredIntegration,
} from "./integration-registry";
import type {
	ApiOperation,
	ConnectionBinding,
	IntegrationOperation,
} from "./integration-types";
import { canonicalJson, type OperationPlan } from "./openapi-operation";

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

export type ConfiguredIntegrationOperation = Readonly<{
	key: string;
	integrationId: string;
	operation: string;
	title: string;
	description: string;
	scope: string;
	revision: string;
	plan: OperationPlan;
	registration: RegisteredIntegration;
	definition: IntegrationOperation;
}>;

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
		registration.definition.operations.map((definition) => {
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
			}) satisfies ConfiguredIntegrationOperation;
		}),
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

export type ConfiguredIntegration = NonNullable<
	ReturnType<typeof configuredIntegration>
>;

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
		registration.definition.operations.map((definition) => {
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
			}) satisfies ConfiguredIntegrationOperation;
		}),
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

/** Pure response transform, then the public output check. Shared by reads and
 * by the write path, where a failure here is outcome-unknown. */
export function publicOutput(
	operation: ConfiguredIntegrationOperation,
	result: unknown,
) {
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
