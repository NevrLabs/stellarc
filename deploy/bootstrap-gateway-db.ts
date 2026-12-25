#!/usr/bin/env bun
// Gateway database bootstrap for a fresh environment: schema + Better Auth
// tables + the platform bootstrap principal + the model-share table.
// Env: GATEWAY_DATABASE_URL (schema owner), GATEWAY_ORIGIN,
// GATEWAY_ISSUER_ORIGIN, GATEWAY_BOOTSTRAP_SUBJECT (the operator's user id at
// the issuer: only that login may sign in). Run once per environment before
// first deploy, after the issuer's owner migration.
import { Pool } from "pg";
import postgres from "postgres";
import { getMigrations } from "better-auth/db/migration";
import { gatewaySchema, gatewayStore } from "../packages/core-auth/src/store";
import { gatewayAuth } from "../packages/core-auth/src/auth";

const ownerDsn = process.env.GATEWAY_DATABASE_URL;
const origin = process.env.GATEWAY_ORIGIN;
const issuerOrigin = process.env.GATEWAY_ISSUER_ORIGIN;
const subject = process.env.GATEWAY_BOOTSTRAP_SUBJECT;
if (!ownerDsn || !origin || !issuerOrigin || !subject)
	throw new Error(
		"GATEWAY_DATABASE_URL, GATEWAY_ORIGIN, GATEWAY_ISSUER_ORIGIN, GATEWAY_BOOTSTRAP_SUBJECT required",
	);
const secret = process.env.GATEWAY_BOOTSTRAP_SECRET ?? "bootstrap-secret-replace-with-wrangler-secret";

const owner = postgres(ownerDsn, { max: 2, onnotice: () => {} });
const ownerPool = new Pool({ connectionString: ownerDsn, max: 2 });
await owner.unsafe(gatewaySchema);
const authConfig = {
	origin,
	issuer: issuerOrigin,
	clientSecret: "bootstrap-placeholder",
	secret,
	database: ownerPool,
	authorizationEndpoint: issuerOrigin + "/api/auth/oauth2/authorize",
	tokenEndpoint: issuerOrigin + "/api/auth/oauth2/token",
	jwksUri: issuerOrigin + "/api/auth/jwks",
	audit: gatewayStore(owner).securityEvent,
	approved: gatewayStore(owner).human,
};
await (
	await getMigrations(gatewayAuth(authConfig).auth.options)
).runMigrations();
await gatewayStore(owner).bootstrap("operator", subject, "stellarc");
// Prelink the issuer login: sign-in never registers users or links by email.
await owner`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES ('operator','Stellarc operator','operator@identity.invalid',true,now(),now()) ON CONFLICT(id) DO NOTHING`;
await owner`INSERT INTO account(id,"userId","accountId","providerId","createdAt","updatedAt") VALUES ('zitadel-operator','operator',${subject},'zitadel',now(),now()) ON CONFLICT(id) DO NOTHING`;
await owner`CREATE TABLE IF NOT EXISTS gw_model_share (
	id uuid PRIMARY KEY, org text NOT NULL,
	principal text NOT NULL REFERENCES gw_principal(id),
	connection text NOT NULL, expires_at timestamptz NOT NULL,
	remaining integer NOT NULL CHECK (remaining >= 0),
	revoked boolean NOT NULL DEFAULT false,
	issued_by text NOT NULL REFERENCES gw_principal(id)
)`;
await owner`CREATE UNIQUE INDEX IF NOT EXISTS gw_model_share_current
	ON gw_model_share(org,principal,connection) WHERE NOT revoked`;
console.log("GATEWAY_DB_MIGRATED");
await owner.end();
await ownerPool.end();
