import { PgClient } from "@effect/sql-pg";
import { Effect, ManagedRuntime, Redacted } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import postgres, { type Row } from "postgres";
import {
	type AdmissionTransaction,
	Denied,
	gatewayStore,
} from "../../../packages/core-auth/src/store";
import { modelShares } from "./model-shares";
import {
	adapterConnection,
	adapterProviderRoute,
	loadModelConfigFile,
	validateAdapterModelConfig,
} from "./provider-adapters";

const usage =
	"usage: model-share-cli.ts issue <alias> <operator> <principal> <ttl-seconds> <calls> | revoke <alias> <operator> <share>";

async function main() {
	const [action, alias, operator, subject, ttlText, callsText] =
		process.argv.slice(2);
	const ownerUrl = process.env.GATEWAY_OWNER_DATABASE_URL;
	const configPath = process.env.GATEWAY_MODEL_CONFIG_PATH;
	if (!ownerUrl) throw new Error("GATEWAY_OWNER_DATABASE_URL required");
	if (!configPath) throw new Error("GATEWAY_MODEL_CONFIG_PATH required");
	if (!action || !alias || !operator || !subject) throw new Error(usage);
	const config = validateAdapterModelConfig(loadModelConfigFile(configPath));
	const route = config.routes.find((candidate) => candidate.alias === alias);
	if (!route) throw new Denied(404, "model_not_found");
	const binding = adapterConnection(config, route.connection);
	const providerRoute = adapterProviderRoute(config, route, route.wires[0]);
	const sql = postgres(ownerUrl, {
		max: 2,
		connect_timeout: 3,
		onnotice: () => {},
	});
	const admissionRuntime = ManagedRuntime.make(
		PgClient.layer({
			url: Redacted.make(ownerUrl),
			maxConnections: 2,
			connectTimeout: 3000,
			acquireTimeout: 3000,
			idleTimeout: 10000,
			applicationName: "stellarc-model-share-cli",
			startupParameters: { statement_timeout: "3000", lock_timeout: "2000" },
		}),
	);
	const admission: AdmissionTransaction = (work) =>
		admissionRuntime.runPromise(
			Effect.flatMap(SqlClient, (sql) =>
				sql.withTransaction(
					Effect.contextWith((context) => {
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
			),
		);
	try {
		const store = gatewayStore(sql, admission);
		const policy = modelShares(
			store,
			binding.org,
			binding.connection,
			providerRoute,
		);
		if (action === "issue") {
			if (
				ttlText === undefined ||
				callsText === undefined ||
				!/^\d{1,4}$/.test(ttlText) ||
				!/^\d{1,4}$/.test(callsText)
			)
				throw new Denied(400, "invalid_model_share");
			const ttl = Number(ttlText);
			const calls = Number(callsText);
			const share = await policy.issue(operator, subject, ttl, calls);
			console.log(JSON.stringify({ share, connection: policy.connection }));
			return;
		}
		if (action === "revoke") {
			if (ttlText !== undefined || callsText !== undefined)
				throw new Error(usage);
			await policy.revoke(operator, subject);
			console.log(JSON.stringify({ revoked: true, share: subject }));
			return;
		}
		throw new Error(usage);
	} finally {
		await admissionRuntime.dispose();
		await sql.end();
	}
}

if (import.meta.main) {
	try {
		await main();
	} catch (error) {
		let reason = "model_share_cli_failed";
		if (error instanceof Denied) reason = error.reason;
		else if (
			error instanceof Error &&
			(error.message.startsWith("usage:") ||
				error.message.startsWith("GATEWAY_") ||
				error.message.startsWith("Invalid adapter model configuration"))
		)
			reason = error.message;
		console.error(reason);
		process.exit(1);
	}
}
