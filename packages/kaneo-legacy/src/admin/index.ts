import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../database/effect-sql";
import { isInstanceAdmin } from "../utils/is-instance-admin";

const admin = new Hono<{
  Variables: {
    user: { role?: string | null } | null;
    userId: string;
  };
}>();

admin.use("*", async (c, next) => {
  if (!(await isInstanceAdmin(c))) {
    throw new HTTPException(403, {
      message: "Instance administrator required",
    });
  }
  await next();
});

admin.get("/status", async (c) => {
  const [counts] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        users: number;
        organizations: number;
        githubInstallations: number;
      }>`SELECT (SELECT count(*) FROM "user")::int AS users,
          (SELECT count(*) FROM organization)::int AS organizations,
          (SELECT count(*) FROM organization_github_installation)::int
            AS "githubInstallations"`,
    ),
  );

  const githubApp = {
    configured: Boolean(
      process.env.GITHUB_APP_ID &&
        process.env.GITHUB_APP_NAME &&
        process.env.GITHUB_WEBHOOK_SECRET &&
        (process.env.GITHUB_PRIVATE_KEY ||
          process.env.GITHUB_PRIVATE_KEY_BASE64),
    ),
    appId: process.env.GITHUB_APP_ID || null,
    appName: process.env.GITHUB_APP_NAME || null,
    privateKeyConfigured: Boolean(
      process.env.GITHUB_PRIVATE_KEY || process.env.GITHUB_PRIVATE_KEY_BASE64,
    ),
    webhookSecretConfigured: Boolean(process.env.GITHUB_WEBHOOK_SECRET),
    installationCount: counts.githubInstallations,
    source: "Environment variables",
  };

  return c.json({
    counts,
    githubApp,
    authentication: {
      password: process.env.DISABLE_PASSWORD_REGISTRATION !== "true",
      emailOtp:
        process.env.DISABLE_EMAIL_OTP_SIGN_IN !== "true" &&
        Boolean(process.env.SMTP_HOST),
      guest: process.env.DISABLE_GUEST_ACCESS !== "true",
      github: Boolean(
        (process.env.GITHUB_OAUTH_CLIENT_ID || process.env.GITHUB_CLIENT_ID) &&
          (process.env.GITHUB_OAUTH_CLIENT_SECRET ||
            process.env.GITHUB_CLIENT_SECRET),
      ),
      google: Boolean(
        process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET,
      ),
      discord: Boolean(
        process.env.DISCORD_CLIENT_ID && process.env.DISCORD_CLIENT_SECRET,
      ),
      oidc: Boolean(
        process.env.CUSTOM_OAUTH_CLIENT_ID &&
          process.env.CUSTOM_OAUTH_CLIENT_SECRET,
      ),
      oidcDiscoveryUrl: process.env.CUSTOM_OAUTH_DISCOVERY_URL || null,
      source: "Environment variables",
    },
    instance: {
      apiUrl: process.env.KANEO_API_URL || "http://localhost:1337",
      clientUrl: process.env.KANEO_CLIENT_URL || "http://localhost:5173",
      registration: process.env.DISABLE_REGISTRATION !== "true",
      loginForm: process.env.DISABLE_LOGIN_FORM !== "true",
      cloudMode: process.env.KANEO_CLOUD === "true",
      databaseConfigured: Boolean(
        process.env.DATABASE_URL || process.env.POSTGRES_PASSWORD,
      ),
      redisConfigured: Boolean(
        process.env.REDIS_URL ||
          process.env.REDIS_SENTINELS ||
          process.env.REDIS_CLUSTER_NODES,
      ),
      objectStorageConfigured: Boolean(process.env.S3_BUCKET),
      source: "Environment variables",
    },
  });
});

admin.get("/organizations", async (c) => {
  const organizations = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        id: string;
        name: string;
        slug: string;
        reposEnabled: boolean;
        createdAt: Date;
        memberCount: number;
        githubInstallationCount: number;
      }>`SELECT organization.id, organization.name, organization.slug,
          organization.repos_enabled AS "reposEnabled",
          organization.created_at AS "createdAt",
          count(DISTINCT member.id)::int AS "memberCount",
          count(DISTINCT installation.id)::int AS "githubInstallationCount"
        FROM organization
          LEFT JOIN organization_member member
            ON member.organization_id = organization.id
          LEFT JOIN organization_github_installation installation
            ON installation.organization_id = organization.id
        GROUP BY organization.id
        ORDER BY organization.name`,
    ),
  );

  return c.json(organizations);
});

export default admin;
