import assert from "node:assert/strict";
import { discoverResend } from "./integration-catalog";
import { configuredIntegration } from "./integrations";

const source = "https://integrations.sh/api/resend.com/surface";
const body = {
	version: 3,
	domain: "resend.com",
	discoveredAt: "2026-08-14T10:33:50.506Z",
	surfaces: [
		{
			slug: "resend-rest-api-2",
			type: "http",
			url: "https://api.resend.com",
			spec: "https://resend.com/openapi.yaml",
			auth: { status: "required" },
			credential: "private-catalog-field",
			operations: [{ method: "POST" }],
		},
	],
};
const response = (data: unknown) => Response.json(data);
const fixture = (reply: Response): typeof fetch =>
	(async (input, init) => {
		assert.equal(input, source);
		assert.equal(init?.redirect, "error");
		assert.equal(init?.credentials, "omit");
		assert.equal(new Headers(init?.headers).has("authorization"), false);
		return reply;
	}) as typeof fetch;
const env = {
	GATEWAY_RESEND_ORG: "alpha",
	GATEWAY_RESEND_CONNECTION: "fixture",
	GATEWAY_RESEND_SECRET: "fixture-key",
};
const binding = configuredIntegration(env);
assert.ok(binding);
const candidate = await discoverResend(fixture(response(body)));
assert.deepEqual(candidate, {
	status: "candidate",
	source,
	sourceVersion: 3,
	sourceRevision: body.discoveredAt,
	domain: "resend.com",
	surface: "resend-rest-api-2",
	reportedAuth: "required",
});
const surface = body.surfaces[0];
assert.ok(surface);
const update = {
	...body,
	discoveredAt: "2026-09-01T00:00:00.000Z",
	surfaces: [{ ...surface, auth: { status: "unknown" } }],
};
assert.equal(
	(await discoverResend(fixture(response(update)))).reportedAuth,
	"unknown",
);
assert.throws(() =>
	configuredIntegration({ ...env, GATEWAY_RESEND_CONNECTION: "" }),
);
const validJson = JSON.stringify(body);
const budget = 65_536;
const atLimit = validJson.padEnd(budget);
assert.equal(Buffer.byteLength(atLimit), budget);
assert.deepEqual(
	await discoverResend(
		fixture(
			new Response(atLimit, {
				headers: { "content-type": "application/json" },
			}),
		),
	),
	candidate,
);
for (const reply of [
	response({ ...body, version: 4 }),
	response({ ...body, surfaces: [surface, surface] }),
	response({
		...body,
		surfaces: [{ ...surface, url: "https://other.invalid" }],
	}),
	response({
		...body,
		surfaces: [{ ...surface, auth: { status: "unexpected" } }],
	}),
	new Response(validJson, { headers: { "content-type": "text/html" } }),
	Response.json(body, { status: 503 }),
	new Response(`${atLimit} `, {
		headers: { "content-type": "application/json" },
	}),
])
	await assert.rejects(discoverResend(fixture(reply)), {
		message: "Integration catalog unavailable or invalid",
	});
assert.equal(configuredIntegration(env)?.scope, binding.scope);
assert.equal(configuredIntegration(env)?.plan, binding.plan);
console.log("PASS integration-catalog-candidate-only-and-bounded");
