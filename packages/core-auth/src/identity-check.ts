import assert from "node:assert/strict";
import { validateAdapterModelConfig } from "../../../apps/llmgw/src/provider-adapters";
import { gatewayApp } from "../../../apps/stellarc-gateway/src/main";
import {
	configuredCloudflare,
	configuredGmail,
	configuredIntegration,
	configuredVantage,
	configuredWriteFixture,
} from "../../../apps/toolgw/src/integrations";
import { createToolApprovals } from "../../../apps/toolgw/src/tool-approval";
import { agentsHttp, staticOperatorAuth } from "../../agents/src/http";
import { appsHttp } from "../../apps/src/index";
import { type ActorKind, actorRef, ORG_ID, parseActorRef } from "./identity";
import { issuerTokens } from "./issuer-tokens";
import { gatewayStore } from "./store";

// No database and no network: what gets past the look at an id ends here.
const PAST = "past the rule";
let asked = 0;
const beyond = () => {
	asked++;
	throw new Error(PAST);
};
globalThis.fetch = beyond as never;
const database = Object.assign(beyond, { begin: beyond }) as never;

const longest = "a".repeat(64);
const good = ["acme", "Abc_1", "_a", "-a", "0", longest];
const bad = [
	`${longest}a`,
	"a.b",
	"a/b",
	"a b",
	"acme\n",
	"\nacme",
	"a:b",
	"é",
];

const store = gatewayStore(database);
const approvals = createToolApprovals(store, new Uint8Array(32), {
	maxPayloadBytes: 4096,
	maxProjectionBytes: 1024,
	maxPendingPerOrg: 64,
	claimLeaseSeconds: 3,
});
const approval = "00000000-0000-4000-8000-000000000000";
const issuer = issuerTokens(
	{
		app: "gateway",
		origin: "https://auth.invalid",
		audience: "https://gateway.invalid",
		clientId: "fixture",
		clientSecret: "fixture",
		instance: `inst_${"0".repeat(32)}`,
	},
	beyond as never,
	{ warn: () => {} },
);
const nobody = { operatorAuth: staticOperatorAuth(undefined) };
const kernel = (http: { handler: (request: Request) => Promise<Response> }) =>
	async function ask(id: string, path: string) {
		const url = `https://kernel.invalid/orgs/${encodeURIComponent(id)}/v1/${path}`;
		const { status } = await http.handler(new Request(url));
		if (status !== 401) throw new Error(String(status));
	};
const agents = kernel(agentsHttp(database, nobody));
const apps = kernel(appsHttp(database, nobody));
const gateway = (settings: Record<string, string>) =>
	gatewayApp({
		GATEWAY_ORIGIN: "https://gateway.invalid",
		GATEWAY_OIDC_ISSUER: "https://issuer.invalid",
		GATEWAY_ENABLE_LIVE: "approved",
		GATEWAY_MODEL_SHARE_CONNECTION: "pool",
		...settings,
	});

const share = "Invalid model share configuration";
const noDatabase = "Missing GATEWAY_DATABASE_URL";
const settings = (name: string, id: string) => ({
	[`GATEWAY_${name}_ORG`]: id,
	[`GATEWAY_${name}_CONNECTION`]: "fixture",
	[`GATEWAY_${name}_SECRET`]: "fixture",
});
const row = { actor: "a", subject: "a", runId: "r", request: "q", trace: "" };
const operation = {
	operation: "resend-emails",
	revision: "r1",
	method: "POST",
	effectClass: "irreversible",
	binding: "0".repeat(64),
	requestDigest: "0".repeat(64),
} as const;
/** Every place that is sent or configured with an organization's id: what it says
 * to one that it does not take, and to one that it does, if anything. */
const places: Record<
	string,
	[refusal: string, ask: (id: string) => unknown, next?: string]
> = {
	"store: operation scopes": [
		"invalid_config",
		(id) => gatewayStore(database, undefined, new Map([[id, new Set()]])),
	],
	"store: bootstrap": [
		"Invalid org",
		(id) => store.bootstrap("a", "b", id),
		PAST,
	],
	"issuer: a token": [
		"invalid_org",
		async (id) => {
			throw (await issuer.admit("a.b.c", id)).failure;
		},
		"issuer_token_invalid",
	],
	"issuer: a session": [
		"invalid_org",
		async (id) => {
			const session = { key: "0".repeat(43), subject: "alice" };
			throw (await issuer.admitSession(session, id)).failure;
		},
		"issuer_unavailable",
	],
	"issuer: who is in an org": [
		"invalid_org",
		(id) => {
			const session = { key: "0".repeat(43), subject: "alice" };
			return issuer.principals(session, id, {});
		},
		"issuer_unavailable",
	],
	"gateway: shares for Chat": [
		share,
		(id) =>
			gateway({
				...settings("MODEL_SHARE", id),
				GATEWAY_PROVIDER_URL: "https://provider.invalid/v1/chat/completions",
				GATEWAY_PROVIDER_MODEL: "model",
				GATEWAY_PROVIDER_SECRET: "fixture",
			}),
		noDatabase,
	],
	"gateway: shares for Messages": [
		share,
		(id) =>
			gateway({
				...settings("MODEL_SHARE", id),
				GATEWAY_MESSAGES_PROVIDER_URL: "https://provider.invalid/v1/messages",
				GATEWAY_MESSAGES_PROVIDER_MODEL: "model",
				GATEWAY_MESSAGES_PROVIDER_SECRET: "fixture",
			}),
		noDatabase,
	],
	"model gateway: a connection": [
		"Invalid adapter model configuration",
		(org) => {
			const credential = { kind: "api-key", secretRef: "SECRET" };
			const at = { connection: "glm", alias: "glm", upstreamModel: "glm" };
			return validateAdapterModelConfig({
				connections: [
					{ org, connection: "glm", adapterId: "glm-chat", credential },
				],
				routes: [{ ...at, wires: ["chat"] }],
				groups: [],
			});
		},
	],
	"tool gateway: Resend": [
		"Invalid Resend integration configuration",
		(id) => configuredIntegration(settings("RESEND", id)),
	],
	"tool gateway: the write fixture": [
		"Invalid write fixture configuration",
		(id) =>
			configuredWriteFixture({
				...settings("WRITE_FIXTURE", id),
				GATEWAY_WRITE_FIXTURE_SINK: "https://sink.invalid",
			}),
	],
	"tool gateway: Cloudflare": [
		"Invalid Cloudflare integration configuration",
		(id) =>
			configuredCloudflare({
				...settings("CLOUDFLARE", id),
				GATEWAY_CLOUDFLARE_TOKEN: "fixture",
			}),
	],
	"tool gateway: Gmail": [
		"Invalid Gmail integration configuration",
		(id) => configuredGmail(settings("GMAIL", id)),
	],
	// It says the same when it cannot connect, so what counts is whether it tried.
	"tool gateway: Vantage": [
		"not tried",
		async (id) => {
			const before = asked;
			await configuredVantage({
				...settings("VANTAGE", id),
				GATEWAY_VANTAGE_URL: "https://vantage.invalid/mcp",
			}).catch(() => {});
			if (asked === before) throw new Error("not tried");
		},
	],
	"approvals: enqueue": [
		"invalid_context",
		(org) =>
			approvals.enqueue({
				context: { ...row, org },
				identity: operation,
				projection: {},
				frozenArgs: {},
				ttlSeconds: 60,
			}),
		PAST,
	],
	"approvals: cancel": [
		"invalid_context",
		(id) => approvals.systemCancel(approval, id),
		PAST,
	],
	"approvals: decide": [
		"invalid_context",
		(id) => approvals.decide(approval, id, "a", "decline", "browser"),
		PAST,
	],
	"approvals: claim": [
		"invalid_context",
		(id) => approvals.claim(approval, id, "worker", async () => true),
		PAST,
	],
	"approvals: report": [
		"invalid_context",
		(id) => approvals.report(approval, id, "worker", "failed"),
		PAST,
	],
	"approvals: queue": ["invalid_page", (id) => approvals.queue(id), PAST],
	"approvals: detail": [
		"invalid_context",
		(id) => approvals.detail(id, approval),
		PAST,
	],
	"kernel: agents": ["400", (id) => agents(id, "nodes")],
	"kernel: apps": ["400", (id) => apps(id, "apps")],
};

/** What it says, or nothing. */
const said = async (ask: (id: string) => unknown, id: string) => {
	try {
		await ask(id);
	} catch (error) {
		const { reason, message } = error as { reason?: string; message: string };
		return reason ?? message;
	}
};
for (const [place, [refusal, ask, next]] of Object.entries(places)) {
	for (const id of good)
		assert.equal(await said(ask, id), next, `${place} takes ${id}`);
	for (const id of bad)
		assert.equal(
			await said(ask, id),
			refusal,
			`${place} refuses ${JSON.stringify(id)}`,
		);
}
assert.ok(!ORG_ID.test(""));
console.log(
	`PASS one-rule-for-org-ids-in-${Object.keys(places).length}-places`,
);

for (const kind of [
	"user",
	"agent",
	"service",
	"client",
	"node",
	"system",
] as const) {
	assert.equal(actorRef(kind, "8a1"), `${kind}:8a1`);
	assert.deepEqual(parseActorRef(`${kind}:8a1`), { kind, id: "8a1" });
}
assert.equal(actorRef("system", "owner-command"), "system:owner-command");
for (const kind of ["", "User", "org", "operator", "constructor"])
	assert.throws(() => actorRef(kind as ActorKind, "8a1"), /Not an actor/);
for (const id of ["", ...bad]) {
	assert.throws(() => actorRef("user", id), /Not an actor/, id);
	assert.equal(parseActorRef(`user:${id}`), undefined, id);
}
for (const ref of [
	"anonymous",
	"operator",
	"user",
	"users",
	":8a1",
	"User:8a1",
	" user:8a1",
	"org:acme",
	"user:agent:8a1",
	"user:8a1:",
])
	assert.equal(parseActorRef(ref), undefined, ref);
console.log("PASS one-spelling-for-actors");
