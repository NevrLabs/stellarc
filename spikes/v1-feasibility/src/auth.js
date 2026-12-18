// Better Auth 1.7 factory shared by the DO-SQLite and Postgres paths.
// Password hashing: @better-auth/utils resolves its "workerd" export condition to
// node:crypto scrypt (needs nodejs_compat), not the pure-JS @noble/hashes fallback.
import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins";
import { oauthProvider } from "@better-auth/oauth-provider";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { defineAuth } from "./schema.js";

// Plugins are part of the measured bundle and of the generated schema.
const plugins = () => [
  jwt({ disableSettingJwtHeader: true }),
  oauthProvider({ loginPage: "/sign-in", consentPage: "/consent" }),
];
export const authOptions = { plugins: plugins(), disabledPaths: ["/token"] };

export function makeAuth({ db, kit, schema, basePath, baseURL, secret }) {
  return betterAuth({
    ...authOptions,
    plugins: plugins(),
    basePath,
    baseURL,
    secret,
    telemetry: { enabled: false },
    trustedOrigins: [baseURL],
    emailAndPassword: { enabled: true },
    database: drizzleAdapter(db, { provider: kit.dialect, schema }),
  });
}

export const authSchema = (kit) => defineAuth(kit, authOptions);
