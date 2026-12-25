-- Every table of the first release. The ledger is one of them, so that a later
-- step can change it too.
CREATE TABLE auth_migration(
	position integer PRIMARY KEY CHECK (position > 0),
	id text UNIQUE NOT NULL,
	checksum text NOT NULL,
	old_code_ok boolean NOT NULL,
	applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Better Auth's own, as its `compileMigrations()` prints them.
create table "user" (
	"id" text not null primary key,
	"name" text not null,
	"email" text not null unique,
	"emailVerified" boolean not null,
	"image" text,
	"createdAt" timestamptz default CURRENT_TIMESTAMP not null,
	"updatedAt" timestamptz default CURRENT_TIMESTAMP not null,
	"role" text,
	"banned" boolean,
	"banReason" text,
	"banExpires" timestamptz
);
create table "session" (
	"id" text not null primary key,
	"expiresAt" timestamptz not null,
	"token" text not null unique,
	"createdAt" timestamptz default CURRENT_TIMESTAMP not null,
	"updatedAt" timestamptz not null,
	"ipAddress" text,
	"userAgent" text,
	"userId" text not null references "user" ("id") on delete cascade,
	"impersonatedBy" text,
	"activeOrganizationId" text
);
create table "account" (
	"id" text not null primary key,
	"accountId" text not null,
	"providerId" text not null,
	"userId" text not null references "user" ("id") on delete cascade,
	"accessToken" text,
	"refreshToken" text,
	"idToken" text,
	"accessTokenExpiresAt" timestamptz,
	"refreshTokenExpiresAt" timestamptz,
	"scope" text,
	"password" text,
	"createdAt" timestamptz default CURRENT_TIMESTAMP not null,
	"updatedAt" timestamptz not null
);
create table "verification" (
	"id" text not null primary key,
	"identifier" text not null,
	"value" text not null,
	"expiresAt" timestamptz not null,
	"createdAt" timestamptz default CURRENT_TIMESTAMP not null,
	"updatedAt" timestamptz default CURRENT_TIMESTAMP not null
);
create table "jwks" (
	"id" text not null primary key,
	"publicKey" text not null,
	"privateKey" text not null,
	"createdAt" timestamptz not null,
	"expiresAt" timestamptz,
	"alg" text,
	"crv" text
);
create table "organization" (
	"id" text not null primary key,
	"name" text not null,
	"slug" text not null unique,
	"logo" text,
	"createdAt" timestamptz not null,
	"metadata" text
);
create table "member" (
	"id" text not null primary key,
	"organizationId" text not null references "organization" ("id") on delete cascade,
	"userId" text not null references "user" ("id") on delete cascade,
	"role" text not null,
	"createdAt" timestamptz not null
);
create table "invitation" (
	"id" text not null primary key,
	"organizationId" text not null references "organization" ("id") on delete cascade,
	"email" text not null,
	"role" text,
	"status" text not null,
	"expiresAt" timestamptz not null,
	"createdAt" timestamptz default CURRENT_TIMESTAMP not null,
	"inviterId" text not null references "user" ("id") on delete cascade
);
create table "oauthClient" (
	"id" text not null primary key,
	"clientId" text not null unique,
	"clientSecret" text,
	"clientDiscoveryId" text,
	"disabled" boolean,
	"skipConsent" boolean,
	"enableEndSession" boolean,
	"subjectType" text,
	"scopes" jsonb,
	"clientCredentialsScopes" jsonb,
	"userId" text references "user" ("id") on delete cascade,
	"createdAt" timestamptz,
	"updatedAt" timestamptz,
	"name" text,
	"uri" text,
	"icon" text,
	"contacts" jsonb,
	"tos" text,
	"policy" text,
	"softwareId" text,
	"softwareVersion" text,
	"softwareStatement" text,
	"redirectUris" jsonb not null,
	"postLogoutRedirectUris" jsonb,
	"backchannelLogoutUri" text,
	"backchannelLogoutSessionRequired" boolean,
	"tokenEndpointAuthMethod" text,
	"applicationType" text,
	"jwks" text,
	"jwksUri" text,
	"grantTypes" jsonb,
	"responseTypes" jsonb,
	"requirePKCE" boolean,
	"dpopBoundAccessTokens" boolean,
	"referenceId" text,
	"metadata" jsonb
);
create table "oauthResource" (
	"id" text not null primary key,
	"identifier" text not null unique,
	"name" text not null,
	"accessTokenTtl" integer,
	"refreshTokenTtl" integer,
	"signingAlgorithm" text,
	"signingKeyId" text,
	"allowedScopes" jsonb,
	"customClaims" jsonb,
	"dpopBoundAccessTokensRequired" boolean,
	"disabled" boolean,
	"createdAt" timestamptz,
	"updatedAt" timestamptz,
	"policyVersion" integer,
	"metadata" jsonb
);
create table "oauthClientResource" (
	"id" text not null primary key,
	"clientId" text not null references "oauthClient" ("clientId") on delete cascade,
	"resourceId" text not null references "oauthResource" ("identifier") on delete cascade,
	"metadata" jsonb,
	"createdAt" timestamptz
);
create table "oauthRefreshToken" (
	"id" text not null primary key,
	"token" text not null unique,
	"clientId" text not null references "oauthClient" ("clientId") on delete cascade,
	"sessionId" text references "session" ("id") on delete set null,
	"userId" text not null references "user" ("id") on delete cascade,
	"referenceId" text,
	"authorizationCodeId" text,
	"resources" jsonb,
	"requestedUserInfoClaims" jsonb,
	"expiresAt" timestamptz not null,
	"createdAt" timestamptz not null,
	"revoked" timestamptz,
	"rotatedAt" timestamptz,
	"rotationReplayResponse" text,
	"rotationReplayExpiresAt" timestamptz,
	"authTime" timestamptz,
	"confirmation" jsonb,
	"scopes" jsonb not null
);
create table "oauthAccessToken" (
	"id" text not null primary key,
	"token" text not null unique,
	"clientId" text not null references "oauthClient" ("clientId") on delete cascade,
	"sessionId" text references "session" ("id") on delete set null,
	"userId" text references "user" ("id") on delete cascade,
	"referenceId" text,
	"authorizationCodeId" text,
	"resources" jsonb,
	"requestedUserInfoClaims" jsonb,
	"refreshId" text references "oauthRefreshToken" ("id") on delete cascade,
	"expiresAt" timestamptz not null,
	"createdAt" timestamptz not null,
	"revoked" timestamptz,
	"confirmation" jsonb,
	"scopes" jsonb not null
);
create table "oauthConsent" (
	"id" text not null primary key,
	"clientId" text not null references "oauthClient" ("clientId") on delete cascade,
	"userId" text references "user" ("id") on delete cascade,
	"referenceId" text,
	"resources" jsonb,
	"requestedUserInfoClaims" jsonb,
	"scopes" jsonb not null,
	"createdAt" timestamptz not null,
	"updatedAt" timestamptz not null
);
create table "oauthClientAssertion" (
	"id" text not null primary key,
	"expiresAt" timestamptz not null
);
create index "session_userId_idx" on "session" ("userId");
create index "account_userId_idx" on "account" ("userId");
create index "verification_identifier_idx" on "verification" ("identifier");
create index "member_organizationId_idx" on "member" ("organizationId");
create index "member_userId_idx" on "member" ("userId");
create index "invitation_organizationId_idx" on "invitation" ("organizationId");
create index "invitation_email_idx" on "invitation" ("email");
create index "oauthClient_userId_idx" on "oauthClient" ("userId");
create index "oauthClientResource_clientId_idx" on "oauthClientResource" ("clientId");
create index "oauthClientResource_resourceId_idx" on "oauthClientResource" ("resourceId");
create index "oauthRefreshToken_clientId_idx" on "oauthRefreshToken" ("clientId");
create index "oauthRefreshToken_sessionId_idx" on "oauthRefreshToken" ("sessionId");
create index "oauthRefreshToken_userId_idx" on "oauthRefreshToken" ("userId");
create index "oauthRefreshToken_authorizationCodeId_idx" on "oauthRefreshToken" ("authorizationCodeId");
create index "oauthAccessToken_clientId_idx" on "oauthAccessToken" ("clientId");
create index "oauthAccessToken_sessionId_idx" on "oauthAccessToken" ("sessionId");
create index "oauthAccessToken_userId_idx" on "oauthAccessToken" ("userId");
create index "oauthAccessToken_authorizationCodeId_idx" on "oauthAccessToken" ("authorizationCodeId");
create index "oauthAccessToken_refreshId_idx" on "oauthAccessToken" ("refreshId");
create index "oauthConsent_clientId_idx" on "oauthConsent" ("clientId");
create index "oauthConsent_userId_idx" on "oauthConsent" ("userId");
create unique index "oauthClientResource_clientId_resourceId_uidx" on "oauthClientResource" ("clientId", "resourceId");

-- The platform org pin, and the audit trail.
CREATE TABLE auth_platform(one boolean PRIMARY KEY CHECK (one), org_id text UNIQUE NOT NULL);
CREATE TABLE auth_audit(
	id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	at timestamptz NOT NULL DEFAULT clock_timestamp(),
	actor text NOT NULL,
	kind text NOT NULL,
	subject text NOT NULL,
	detail jsonb NOT NULL DEFAULT '{}'
);

-- The App registry.
CREATE TABLE auth_app(
	app text PRIMARY KEY,
	audience text UNIQUE NOT NULL,
	client_id text UNIQUE NOT NULL,
	manifest jsonb,
	version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
	created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
	app_sessions boolean NOT NULL DEFAULT false,
	sign_out text NOT NULL DEFAULT 'all' CHECK (sign_out IN ('all', 'app'))
);
CREATE TABLE auth_permission(app text NOT NULL REFERENCES auth_app(app) ON DELETE CASCADE, permission text NOT NULL, PRIMARY KEY (app, permission));

-- What an org may be granted, and what its role names grant.
CREATE TABLE auth_org_ceiling(org_id text NOT NULL, permission text NOT NULL, PRIMARY KEY (org_id, permission));
CREATE TABLE auth_role_grant(org_id text NOT NULL, role text NOT NULL, permission text NOT NULL, PRIMARY KEY (org_id, role, permission));

-- Agents. Disabling one is final, for the owner role and in replica mode too.
CREATE TABLE auth_agent(
	id text PRIMARY KEY CHECK (id ~ '^agent_[0-9a-f]{32}$'),
	org_id text NOT NULL,
	name text NOT NULL,
	status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
	created_by text NOT NULL,
	created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
	disabled_by text,
	disabled_at timestamptz,
	CHECK ((status = 'disabled') = (disabled_by IS NOT NULL AND disabled_at IS NOT NULL)),
	CONSTRAINT auth_agent_disabled_paired CHECK ((status = 'disabled') = (disabled_by IS NOT NULL) AND (status = 'disabled') = (disabled_at IS NOT NULL)),
	UNIQUE (org_id, name)
);
CREATE TABLE auth_agent_role(
	agent_id text NOT NULL REFERENCES auth_agent(id),
	role text NOT NULL CHECK (role ~ '^[a-z][a-z0-9_-]{0,63}$' AND role <> 'owner'),
	PRIMARY KEY (agent_id, role)
);
-- agents.ts compares this body, to the letter, at every startup.
CREATE FUNCTION auth_agent_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF OLD.status = 'disabled' THEN
		RAISE EXCEPTION 'agent % is disabled for good', OLD.id USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END $$;
CREATE TRIGGER auth_agent_final BEFORE UPDATE ON auth_agent FOR EACH ROW EXECUTE FUNCTION auth_agent_final();
ALTER TABLE auth_agent ENABLE ALWAYS TRIGGER auth_agent_final;

-- How long sign-ins and tokens last. Without a lifetime of its own, an
-- audience's tokens would get the provider's limit of an hour.
CREATE TABLE auth_settings(
	one boolean PRIMARY KEY CHECK (one),
	session_seconds integer NOT NULL DEFAULT 28800 CHECK (session_seconds BETWEEN 300 AND 2592000),
	stay_signed_in_seconds integer CHECK (stay_signed_in_seconds BETWEEN session_seconds AND 7776000)
);
INSERT INTO auth_settings(one) VALUES (true);
ALTER TABLE "oauthResource"
	ALTER COLUMN "accessTokenTtl" SET DEFAULT 300,
	ALTER COLUMN "accessTokenTtl" SET NOT NULL,
	ADD CONSTRAINT auth_token_lifetime CHECK ("accessTokenTtl" BETWEEN 60 AND 3600);

-- App sessions, gone with their browser session.
CREATE TABLE auth_app_session(
	key_hash text PRIMARY KEY CHECK (key_hash ~ '^[0-9a-f]{64}$'),
	client_id text NOT NULL REFERENCES auth_app(client_id),
	session_id text NOT NULL REFERENCES session(id) ON DELETE CASCADE,
	user_id text NOT NULL,
	sign_out text NOT NULL CHECK (sign_out IN ('all', 'app')),
	created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX auth_app_session_by_session ON auth_app_session(session_id);
CREATE TABLE auth_app_session_token(jti text PRIMARY KEY, session_id text NOT NULL REFERENCES session(id) ON DELETE CASCADE);
CREATE INDEX auth_app_session_token_by_session ON auth_app_session_token(session_id);
