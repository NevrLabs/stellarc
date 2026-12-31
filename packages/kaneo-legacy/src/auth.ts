import { apiKey } from "@better-auth/api-key";
import { PgTypes } from "@effect/sql-pg";
import {
  parseBoolEnv,
  sendMagicLinkEmail,
  sendOrganizationInvitationEmail,
  sendOtpEmail,
} from "@kaneo/email";
import {
  ac,
  DEFAULT_ROLE_NAMES,
  defaultRolePayloads,
  owner,
} from "@kaneo/permissions";
import bcrypt from "bcryptjs";
import { betterAuth } from "better-auth";
import {
  APIError,
  createAuthMiddleware,
} from "better-auth/api";
import {
  admin as adminPlugin,
  anonymous,
  bearer,
  deviceAuthorization,
  emailOTP,
  genericOAuth,
  lastLoginMethod,
  magicLink,
  openAPI,
  organization,
} from "better-auth/plugins";
import type { AccessControl } from "better-auth/plugins/access";
import type { UserWithAnonymous } from "better-auth/plugins/anonymous";
import type { BetterAuthPlugin } from "better-auth/types";
import { config } from "dotenv-mono";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { getDatabasePool } from "./database";
import { runSql } from "./database/effect-sql";
import { publishEvent } from "./events";
import { syncOidcTeams } from "./oidc-team-sync/service";
import { checkOrganizationName } from "./utils/check-organization-name";
import {
  checkRegistrationAllowed,
  hasPendingInvitationForEmail,
} from "./utils/check-registration-allowed";
import { mapCustomOAuthProfileToUser } from "./utils/custom-oauth-profile";
import { generateDemoName } from "./utils/generate-demo-name";
import { getInvitationEmailSubject } from "./utils/get-invitation-email-subject";
import { getOrganizationInvitationEmailCopy } from "./utils/get-organization-invitation-email-copy";
import getSettings from "./utils/get-settings";
import { getGithubSsoOAuthCredentials } from "./utils/github-sso-env";
import { isCloud } from "./utils/is-cloud";
import { isDisposableEmail } from "./utils/is-disposable-email";
import { isLocalSignInPath } from "./utils/is-local-sign-in-path";
import { verifyTurnstile } from "./utils/verify-turnstile";
import { verifyApiKey } from "./utils/verify-api-key";

config();

const githubSso = getGithubSsoOAuthCredentials();

// E3 (env-honesty): a typo on a security-intent variable fails at boot naming
// the variable — never silently re-enables registration. Unset or blank keeps
// this seam's historical default (registration enabled). Exported for the
// doc's keep-working play (docs/design/env-honesty-contracts.md, E2).
export const isRegistrationDisabled =
  parseBoolEnv("DISABLE_REGISTRATION", process.env.DISABLE_REGISTRATION) ??
  false;
const isPasswordRegistrationDisabled =
  process.env.DISABLE_PASSWORD_REGISTRATION === "true";
const isLoginFormDisabled = process.env.DISABLE_LOGIN_FORM === "true";
const isEmailOtpSignInDisabled =
  process.env.DISABLE_EMAIL_OTP_SIGN_IN === "true";

function normalizeInvitationId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  if (!/^[a-z0-9_-]{1,128}$/i.test(normalized)) return undefined;
  return normalized;
}

function isOAuthCallbackPath(path: unknown): boolean {
  if (typeof path !== "string") return false;
  return path.startsWith("/callback/") || path.startsWith("/oauth2/callback/");
}

const apiUrl = process.env.KANEO_API_URL || "http://localhost:1337";
const clientUrl = process.env.KANEO_CLIENT_URL || "http://localhost:5173";
const isHttps = apiUrl.startsWith("https://");
const isCrossSubdomain = (() => {
  try {
    const apiHost = new URL(apiUrl).hostname;
    const clientHost = new URL(clientUrl).hostname;
    return (
      apiHost !== clientHost &&
      apiHost !== "localhost" &&
      clientHost !== "localhost"
    );
  } catch {
    return false;
  }
})();

const trustedOrigins = [clientUrl];
try {
  const apiOrigin = new URL(apiUrl);
  const apiOriginString = `${apiOrigin.protocol}//${apiOrigin.host}`;
  if (!trustedOrigins.includes(apiOriginString)) {
    trustedOrigins.push(apiOriginString);
  }
} catch {}

const baseURLWithoutPath = (() => {
  try {
    const url = new URL(apiUrl);
    return `${url.protocol}//${url.host}`;
  } catch {
    return apiUrl.split("/").slice(0, 3).join("/"); // Get protocol://host
  }
})();

if (process.env.AUTH_SECRET && process.env.AUTH_SECRET.length < 32) {
  console.error(
    "AUTH_SECRET is less than 32 characters, please generate a new one.",
  );
  process.exit(1);
}

async function getUserLocale(email: string) {
  const [user] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ locale: string | null }>`
        SELECT locale FROM "user" WHERE email = ${email} LIMIT 1`,
    ),
  );

  return user?.locale ?? null;
}

async function countUsers() {
  const [row] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ count: number }>`SELECT count(*)::int AS count FROM "user"`,
    ),
  );
  return row.count;
}

function getLocaleKey(locale?: string | null) {
  return locale?.toLowerCase().startsWith("de") ? "de" : "en";
}

function getAuthEmailCopy(locale?: string | null) {
  return getLocaleKey(locale) === "de"
    ? {
        magicLinkSubject: "Anmeldelink fuer Kaneo",
        otpSubject: "Bestaetigungscode fuer Kaneo",
      }
    : {
        magicLinkSubject: "Login for Kaneo",
        otpSubject: "Authentication code for Kaneo",
      };
}

function getDeviceAuthClientIds(): Set<string> {
  const raw = process.env.DEVICE_AUTH_CLIENT_IDS?.trim();
  if (raw) {
    return new Set(
      raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );
  }
  return new Set(["kaneo-cli", "kaneo-mcp"]);
}

const DEFAULT_TRUSTED_PROXIES = [
  "127.0.0.0/8",
  "::1/128",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
];

function trustedProxies(): string[] {
  const raw = process.env.TRUSTED_PROXIES?.trim();
  if (!raw) {
    return DEFAULT_TRUSTED_PROXIES;
  }
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function getDeviceAuthVerificationUri(): string {
  const base = clientUrl.replace(/\/$/, "");
  return `${base}/device`;
}

/**
 * What Kaneo's tables and Better Auth's Drizzle adapter did, and its own
 * PostgreSQL adapter does not.
 */
const storesAsBefore = {
  id: "stores-as-before",
  schema: {
    // Better Auth has no such field. The table's name is here as well, because
    // that of the last plugin with the table counts.
    deviceCode: {
      modelName: "device_code",
      fields: {
        updatedAt: {
          type: "date",
          fieldName: "updated_at",
          required: false,
          onUpdate: () => new Date(),
        },
      },
    },
  },
  init({ adapter }) {
    // No transactions. Better Auth finds out from a refused insert that somebody
    // was put into a team at the same moment, and then reads the row: in a
    // transaction PostgreSQL refuses that too, and the request ends in a 500.
    if (adapter.options) adapter.options.adapterConfig.transaction = false;
    // Counting a team's members up or down is a change of the team. With `set`,
    // even an empty one, Better Auth writes `onUpdate` columns here as well.
    const { incrementOne } = adapter;
    adapter.incrementOne = (change) =>
      incrementOne({ ...change, set: change.set ?? {} });
  },
} satisfies BetterAuthPlugin;

export const auth = betterAuth({
  baseURL: baseURLWithoutPath,
  trustedOrigins,
  secret: process.env.AUTH_SECRET || "",
  basePath: "/api/auth",
  // Better Auth's own PostgreSQL adapter. A pool that ended is replaced, so it
  // asks for the current one each time. It writes where the names below say:
  // every column whose name is not that of the field has to be listed.
  database: {
    connect: () => getDatabasePool().connect(),
    end: () => getDatabasePool().end(),
    options: {},
  },
  user: {
    additionalFields: {
      locale: {
        type: "string",
        input: true,
        required: false,
      },
    },
    // Off, so POST /auth/delete-user answers 404. Turning it on needs a check
    // that the user is not the only owner of an organization.
    deleteUser: { enabled: false },
    fields: {
      emailVerified: "email_verified",
      createdAt: "created_at",
      updatedAt: "updated_at",
    },
  },
  verification: {
    fields: {
      expiresAt: "expires_at",
      createdAt: "created_at",
      updatedAt: "updated_at",
    },
  },
  account: {
    fields: {
      accountId: "account_id",
      providerId: "provider_id",
      userId: "user_id",
      accessToken: "access_token",
      refreshToken: "refresh_token",
      idToken: "id_token",
      accessTokenExpiresAt: "access_token_expires_at",
      refreshTokenExpiresAt: "refresh_token_expires_at",
      createdAt: "created_at",
      updatedAt: "updated_at",
    },
    accountLinking: {
      // Link an OAuth/OIDC sign-in to an existing account that shares the same
      // email instead of failing with error=account_not_linked. The listed
      // providers verify the email on their side, so they are trusted to link.
      enabled: true,
      trustedProviders: ["github", "google", "discord", "custom"],
      // Only link to an existing local account after its email has been
      // verified. Without this check, an attacker could pre-register a victim's
      // email with a password account and retain access after the victim signs
      // in through a trusted OAuth/OIDC provider.
      requireLocalEmailVerified: true,
    },
  },
  emailAndPassword: {
    enabled: true,
    autoSignIn: true,
    password: {
      hash: async (password) => {
        return await bcrypt.hash(password, 10);
      },
      verify: async ({ hash, password }) => {
        return await bcrypt.compare(password, hash);
      },
    },
  },
  socialProviders: {
    github: {
      clientId: githubSso.clientId,
      clientSecret: githubSso.clientSecret,
      scope: ["user:email"],
    },
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID || "",
      clientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
    },
    discord: {
      clientId: process.env.DISCORD_CLIENT_ID || "",
      clientSecret: process.env.DISCORD_CLIENT_SECRET || "",
    },
  },
  plugins: [
    ...(process.env.DISABLE_GUEST_ACCESS !== "true"
      ? [
          anonymous({
            generateName: async () => generateDemoName(),
            emailDomainName: "kaneo.app",
            schema: { user: { fields: { isAnonymous: "is_anonymous" } } },
          }),
        ]
      : []),
    lastLoginMethod(),
    magicLink({
      sendMagicLink: async ({ email, url }) => {
        try {
          const locale = await getUserLocale(email);
          const copy = getAuthEmailCopy(locale);
          await sendMagicLinkEmail(email, copy.magicLinkSubject, {
            magicLink: url,
            locale,
          });
        } catch (error) {
          console.error(error);
        }
      },
    }),
    ...(isEmailOtpSignInDisabled
      ? []
      : [
          emailOTP({
            async sendVerificationOTP({ email, otp, type }) {
              if (type === "sign-in") {
                const locale = await getUserLocale(email);
                const copy = getAuthEmailCopy(locale);
                await sendOtpEmail(email, copy.otpSubject, {
                  otp,
                  locale,
                });
              }
            },
          }),
        ]),
    organization({
      // `ac` is created with a narrow `statement` shape (board/task/label/
      // organization + the default org statements), which makes its inferred
      // `newRole` generic incompatible with better-auth's looser
      // `AccessControl` type. Widen via an explicit cast so the plugin
      // accepts our custom statement.
      ac: ac as unknown as AccessControl,
      // Only `owner` stays static so its permissions can never be edited away
      // from the organization creator. `viewer`, `member`, and `admin` are
      // seeded into `organization_role` per organization and resolved via
      // dynamic access control, so admins can fully override (replace) their
      // permissions per organization. See `seedDefaultOrganizationRoles` + the
      // afterCreateOrganization hook.
      roles: { owner },
      dynamicAccessControl: {
        enabled: true,
        maximumRolesPerOrganization: 25,
      },
      teams: {
        enabled: true,
        maximumTeams: 10,
        allowRemovingAllTeams: false,
      },
      schema: {
        organization: {
          modelName: "organization",
          fields: { createdAt: "created_at" },
          additionalFields: {
            // in metadata
            description: {
              type: "string",
              input: true,
              required: false,
            },
            reposEnabled: {
              type: "boolean",
              fieldName: "repos_enabled",
              input: true,
              required: false,
              defaultValue: false,
            },
            tablesEnabled: {
              type: "boolean",
              fieldName: "tables_enabled",
              input: true,
              required: false,
              defaultValue: false,
            },
          },
        },
        member: {
          modelName: "organization_member",
          fields: {
            organizationId: "organization_id",
            userId: "user_id",
            createdAt: "joined_at",
          },
        },
        invitation: {
          modelName: "invitation",
          fields: {
            organizationId: "organization_id",
            teamId: "team_id",
            expiresAt: "expires_at",
            createdAt: "created_at",
            inviterId: "inviter_id",
          },
        },
        organizationRole: {
          modelName: "organization_role",
          fields: {
            organizationId: "organization_id",
            createdAt: "created_at",
            updatedAt: "updated_at",
          },
        },
        team: {
          modelName: "team",
          fields: {
            organizationId: "organization_id",
            memberCount: "member_count",
            createdAt: "created_at",
            updatedAt: "updated_at",
          },
          additionalFields: {
            /*
              KFL-257: team avatar glyph. Registered here rather than behind a
              bespoke endpoint because teams are owned by the organization
              plugin — a custom route would bypass its permission checks.

              `required: false` and no default: existing teams keep rendering
              initials until an icon is chosen. Values share the board/repo
              vocabulary (a lucide name or an emoji) so `lib/resolve-icon`
              handles them with no second implementation.
            */
            icon: {
              type: "string",
              input: true,
              required: false,
            },
            /*
              Sub-teams: parent link surfaced through listTeams so the UI can
              render nesting. NOT writable through Better Auth (`input: false`)
              — parent changes must go through PUT /api/team/:id/parent, which
              enforces same-organization and cycle rejection.
            */
            parentTeamId: {
              type: "string",
              fieldName: "parent_team_id",
              input: false,
              required: false,
            },
          },
        },
        teamMember: {
          modelName: "team_member",
          fields: {
            teamId: "team_id",
            userId: "user_id",
            membershipKey: "membership_key",
            createdAt: "created_at",
          },
        },
        session: {
          fields: {
            activeOrganizationId: "active_organization_id",
            activeTeamId: "active_team_id",
          },
        },
      },
      allowUserToCreateOrganization: (user) => user.role === "admin",
      // Better Auth defaults this to `true`, which blocks any user whose email
      // is not verified from accepting/rejecting an invitation. Kaneo does not
      // verify emails on signup (and guest/anonymous users are unverified by
      // design), so leaving the default on breaks invitation acceptance for
      // everyone. The invitation link id is the actual secret here, so gate on
      // that rather than on email verification.
      requireEmailVerificationOnInvitation: false,
      organizationHooks: {
        beforeUpdateOrganization: async ({ organization, user }) => {
          if (organization.slug !== undefined && user.role !== "admin") {
            throw new APIError("FORBIDDEN", {
              message:
                "Instance administrator required to change organization slug",
            });
          }
        },
        beforeCreateOrganization: async ({ organization }) => {
          const check = checkOrganizationName(organization.name ?? "");
          if (!check.ok) {
            throw new APIError("BAD_REQUEST", { message: check.reason });
          }
          // Single-org mode permits exactly one organization. Enforced here
          // rather than in the UI so the API cannot be used to bypass it.
          if (getSettings().singleOrgMode) {
            const [existing] = await runSql(
              Effect.flatMap(
                SqlClient,
                (sql) => sql`SELECT id FROM organization LIMIT 1`,
              ),
            );
            if (existing) {
              throw new APIError("BAD_REQUEST", {
                message:
                  "This instance runs in single-organization mode and already has an organization",
              });
            }
          }
        },
        afterCreateOrganization: async ({ organization, user }) => {
          // Seed the editable default roles for this organization. Each
          // role's permissions are derived from the compiled-in defaults
          // in `@kaneo/permissions`; admins can later replace them in the
          // Roles UI. We skip names that somehow already exist (this hook
          // is best-effort idempotent — the boot-time backfill is the
          // belt-and-braces path).
          try {
            await runSql(
              Effect.gen(function* () {
                const sql = yield* SqlClient;
                const existing = yield* sql<{ role: string }>`
                  SELECT role FROM organization_role
                  WHERE organization_id = ${organization.id}`;
                const taken = new Set(existing.map((r) => r.role));
                const now = PgTypes.timestamp(new Date());
                const [first, ...rest] = DEFAULT_ROLE_NAMES.filter(
                  (name) => !taken.has(name),
                ).map((name) => ({
                  id: createId(),
                  organization_id: organization.id,
                  role: name,
                  permission: JSON.stringify(defaultRolePayloads[name]),
                  created_at: now,
                  updated_at: now,
                }));
                if (first) {
                  yield* sql`INSERT INTO organization_role ${sql.insert([first, ...rest])}`;
                }
              }),
            );
          } catch (error) {
            console.error(
              "Failed to seed default organization roles for organization",
              organization.id,
              error,
            );
          }

          publishEvent("organization.created", {
            organizationId: organization.id,
            organizationName: organization.name,
            ownerEmail: user.name,
            ownerId: user.id,
          });
        },
      },
      async sendInvitationEmail(data) {
        const inviteLink = `${process.env.KANEO_CLIENT_URL}/invitation/accept/${data.id}`;
        const locale = await getUserLocale(data.email);
        const copy = getOrganizationInvitationEmailCopy(locale);

        const result = await sendOrganizationInvitationEmail(
          data.email,
          getInvitationEmailSubject(
            locale,
            data.inviter.user.name,
            data.organization.name,
          ),
          {
            inviterEmail: data.inviter.user.email,
            inviterName: data.inviter.user.name,
            locale,
            organizationName: data.organization.name,
            invitationLink: inviteLink,
            to: data.email,
            copy,
          },
        );

        if (
          result?.success === false &&
          result.reason === "SMTP_NOT_CONFIGURED"
        ) {
          console.warn(
            "Invitation created but email not sent due to SMTP not being configured",
          );
          return;
        }
      },
    }),
    genericOAuth({
      config: [
        {
          providerId: "custom",
          clientId: process.env.CUSTOM_OAUTH_CLIENT_ID || "",
          clientSecret: process.env.CUSTOM_OAUTH_CLIENT_SECRET,
          authorizationUrl: process.env.CUSTOM_OAUTH_AUTHORIZATION_URL || "",
          tokenUrl: process.env.CUSTOM_OAUTH_TOKEN_URL || "",
          userInfoUrl: process.env.CUSTOM_OAUTH_USER_INFO_URL || "",
          scopes: process.env.CUSTOM_OAUTH_SCOPES?.split(",")
            .map((s) => s.trim())
            .filter(Boolean) || ["profile", "email"],
          responseType: process.env.CUSTOM_OAUTH_RESPONSE_TYPE || "code",
          discoveryUrl: process.env.CUSTOM_OAUTH_DISCOVERY_URL || "",
          pkce: process.env.CUSTOM_AUTH_PKCE !== "false",
          mapProfileToUser: mapCustomOAuthProfileToUser,
        },
      ],
    }),
    bearer(),
    apiKey({
      enableSessionForAPIKeys: true,
      apiKeyHeaders: "x-api-key",
      schema: {
        apikey: {
          fields: {
            configId: "config_id",
            referenceId: "reference_id",
            refillInterval: "refill_interval",
            refillAmount: "refill_amount",
            lastRefillAt: "last_refill_at",
            rateLimitEnabled: "rate_limit_enabled",
            rateLimitTimeWindow: "rate_limit_time_window",
            rateLimitMax: "rate_limit_max",
            requestCount: "request_count",
            lastRequest: "last_request",
            expiresAt: "expires_at",
            createdAt: "created_at",
            updatedAt: "updated_at",
          },
        },
      },
      // The plugin does not ask whether the key's owner is banned.
      customAPIKeyValidator: async ({ key }) =>
        (await verifyApiKey(key)) !== null,
      rateLimit: {
        enabled: true,
        maxRequests: 100,
        timeWindow: 60 * 1000,
      },
    }),
    deviceAuthorization({
      verificationUri: getDeviceAuthVerificationUri(),
      validateClient: async (clientId) =>
        getDeviceAuthClientIds().has(clientId),
      schema: {
        deviceCode: {
          fields: {
            deviceCode: "device_code",
            userCode: "user_code",
            userId: "user_id",
            expiresAt: "expires_at",
            lastPolledAt: "last_polled_at",
            pollingInterval: "polling_interval",
            clientId: "client_id",
          },
        },
      },
    }),
    storesAsBefore,
    adminPlugin({
      defaultRole: "user",
      adminRoles: ["admin"],
      schema: {
        user: { fields: { banReason: "ban_reason", banExpires: "ban_expires" } },
        session: { fields: { impersonatedBy: "impersonated_by" } },
      },
    }),
    openAPI(),
  ],
  session: {
    // A cached session outlives a ban, a demotion and a sign-out elsewhere.
    cookieCache: { enabled: false },
    fields: {
      userId: "user_id",
      expiresAt: "expires_at",
      ipAddress: "ip_address",
      userAgent: "user_agent",
      createdAt: "created_at",
      updatedAt: "updated_at",
    },
  },
  rateLimit: {
    // NEVR-603 (Plane v1.5.0-rc1 #9335 pattern): credential surfaces are
    // rate-limited everywhere, self-hosted included — a limiter that only
    // fires when KANEO_CLOUD is set re-creates the enumeration window the
    // flag was meant to close. Global limits stay conservative; sign-up and
    // invite stay tightened via customRules. The identity api-key create and
    // invitation create/accept endpoints are contract-declared credential
    // routes (packages/contracts/src/scope.ts) and meet this line when their
    // handlers land.
    enabled: true,
    window: 10,
    max: 100,
    customRules: {
      "/sign-up/email": { window: 60, max: 3 },
      "/organization/invite-member": { window: 60, max: 5 },
    },
  },
  databaseHooks: {
    user: {
      create: {
        before: async (user, ctx) => {
          // The anonymous() plugin creates ephemeral users for guest
          // access; registration limits don't apply to them (guest
          // availability is governed by DISABLE_GUEST_ACCESS instead).
          // `isAnonymous` is `input: false` in the plugin schema, so a
          // regular signup request cannot spoof it.
          const userWithAnonymous = user as Partial<UserWithAnonymous>;
          if (userWithAnonymous.isAnonymous) {
            return;
          }

          // Allow the very first signup through even when registration
          // is disabled — that's the instance-admin bootstrap flow.
          // Otherwise a fresh instance with DISABLE_REGISTRATION=true
          // could never be set up because `checkRegistrationAllowed`
          // would reject the first user (qodo bot #3).
          if ((await countUsers()) === 0) {
            return;
          }

          const invitationId = normalizeInvitationId(
            ctx?.body?.invitationId ||
              ctx?.query?.invitationId ||
              ctx?.headers?.get("x-invitation-id"),
          );
          const isOAuthCallback =
            ctx?.path?.startsWith("/callback/") ||
            ctx?.path?.startsWith("/oauth2/callback/");
          if (
            isRegistrationDisabled &&
            isOAuthCallback &&
            (await hasPendingInvitationForEmail(user.email))
          ) {
            return;
          }

          const result = await checkRegistrationAllowed(
            user.email,
            invitationId,
            { allowInvitationByEmail: isOAuthCallbackPath(ctx?.path) },
          );
          if (!result.allowed) {
            throw new APIError("FORBIDDEN", {
              message: result.reason,
            });
          }
        },
        after: async (user) => {
          // The anonymous() plugin creates ephemeral users for guest
          // access; never promote one to instance admin even if no
          // real admin exists yet. `isAnonymous` is contributed by the
          // anonymous plugin's `additionalFields` and isn't part of the
          // base User type, so we narrow through `UserWithAnonymous`.
          const userWithAnonymous = user as Partial<UserWithAnonymous>;
          if (userWithAnonymous.isAnonymous) {
            return;
          }

          // Promote the first user to instance admin atomically.
          //
          // A previous version of this code checked the user count in
          // the `before` hook and returned `role: "admin"`, but the
          // count and the eventual INSERT happened in separate
          // transactions, so two concurrent first-signups could both
          // see count=0 and both become admins (qodo bot #5).
          //
          // We now run the check + promote inside a single transaction
          // guarded by a Postgres advisory lock. Whichever transaction
          // wins the lock first promotes its user; any concurrent
          // transaction then sees totalUserCount > 1 and skips.
          //
          // Note: we count total users (not admins) so that upgrading
          // an existing instance — where every existing user has
          // role=NULL from the new column — doesn't promote the next
          // signup to admin (qodo bot #4).
          await runSql(
            Effect.gen(function* () {
              const sql = yield* SqlClient;
              yield* sql.withTransaction(
                Effect.gen(function* () {
                  yield* sql`SELECT pg_advisory_xact_lock(2026)`;

                  // This hook runs after the user row is committed, so the
                  // just-created user is included in the count. If they are
                  // the only row in the table, this is a fresh-instance
                  // bootstrap and they get promoted to admin.
                  const [row] = yield* sql<{ count: number }>`
                    SELECT count(*)::int AS count FROM "user"`;
                  if (row.count === 1) {
                    yield* sql`UPDATE "user"
                      SET role = 'admin',
                        updated_at = ${PgTypes.timestamp(new Date())}
                      WHERE id = ${user.id}`;
                  }
                }),
              );
            }),
          );
        },
      },
    },
  },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      if (isLoginFormDisabled && isLocalSignInPath(ctx.path)) {
        throw new APIError("FORBIDDEN", {
          message:
            "Local sign-in is disabled. Please use a configured social or OIDC sign-in method.",
        });
      }

      // Block invite-member calls on cloud from anonymous users or to
      // disposable-email addresses. The 2026-05-28 incident saw ~14k phishing
      // invites sent from throwaway disposable-email signups; gating here
      // shuts that path off without affecting self-hosted instances.
      if (ctx.path === "/organization/invite-member" && isCloud()) {
        if (await isGuest(ctx.headers)) {
          throw new APIError("FORBIDDEN", {
            message: "Guest accounts may not send organization invitations.",
          });
        }
        const inviteeEmail = (ctx.body?.email as string | undefined) ?? "";
        if (inviteeEmail && isDisposableEmail(inviteeEmail)) {
          throw new APIError("BAD_REQUEST", {
            message:
              "Invitations to disposable-email addresses are not allowed.",
          });
        }
      }

      const isSignUpPath =
        ctx.path === "/sign-up/email" ||
        ctx.path.startsWith("/callback/") ||
        ctx.path.startsWith("/sign-in/social");

      if (!isSignUpPath) {
        return;
      }

      const isInstanceAdminSetup = (await countUsers()) === 0;

      if (ctx.path === "/sign-up/email") {
        if (isPasswordRegistrationDisabled && !isInstanceAdminSetup) {
          throw new APIError("FORBIDDEN", {
            message:
              "Password registration is currently disabled. Please use a configured social or OIDC sign-in method.",
          });
        }

        // Cloud-only abuse gates on password signup. Self-hosted instances
        // leave KANEO_CLOUD/TURNSTILE_SECRET_KEY unset and skip both.
        if (isCloud() && !isInstanceAdminSetup) {
          const signupEmail = (ctx.body?.email as string | undefined) ?? "";
          if (signupEmail && isDisposableEmail(signupEmail)) {
            throw new APIError("BAD_REQUEST", {
              message:
                "Sign-up with disposable email addresses is not allowed.",
            });
          }

          const turnstileToken =
            (ctx.body?.turnstileToken as string | undefined) ??
            ctx.headers?.get("x-turnstile-token") ??
            null;
          const remoteIp =
            ctx.headers?.get("cf-connecting-ip") ??
            ctx.headers?.get("x-forwarded-for")?.split(",")[0]?.trim() ??
            null;
          const verdict = await verifyTurnstile(turnstileToken, remoteIp);
          if (!verdict.ok) {
            throw new APIError("FORBIDDEN", { message: verdict.reason });
          }
        }
      }

      if (!isRegistrationDisabled || isInstanceAdminSetup) {
        return;
      }

      const email =
        ctx.body?.email ||
        ctx.query?.email ||
        ctx.headers?.get("x-invitation-email");
      const invitationId = normalizeInvitationId(
        ctx.body?.invitationId ||
          ctx.query?.invitationId ||
          ctx.headers?.get("x-invitation-id"),
      );

      if (ctx.path === "/sign-up/email") {
        const result = await checkRegistrationAllowed(email, invitationId);
        if (!result.allowed) {
          throw new APIError("FORBIDDEN", {
            message: result.reason,
          });
        }
      }
    }),
    after: createAuthMiddleware(async (ctx) => {
      // `path` is the route's template, never the address that was asked for.
      // An app that holds an ID token already signs in without the callback.
      const provider =
        ctx.path === "/callback/:id"
          ? ctx.params?.id
          : ctx.path === "/sign-in/social" && ctx.body?.provider;
      if (provider === "custom") {
        const newSession = ctx.context.newSession;
        if (newSession) {
          try {
            await syncOidcTeams(newSession.user.id);
          } catch (error) {
            // Nobody gets in, so nothing of the sign-in may stay either.
            await ctx.context.internalAdapter.deleteSession(
              newSession.session.token,
            );
            throw error;
          }
        }
      }
      if (ctx.path.startsWith("/sign-up") || ctx.path.startsWith("/sign-in")) {
        const newSession = ctx.context.newSession;
        if (newSession) {
          await runSql(
            Effect.gen(function* () {
              const sql = yield* SqlClient;
              const [member] = yield* sql<{ organizationId: string }>`
                SELECT organization_id AS "organizationId"
                FROM organization_member
                WHERE user_id = ${newSession.user.id}
                LIMIT 1`;
              if (member) {
                yield* sql`UPDATE session
                  SET active_organization_id = ${member.organizationId},
                    updated_at = ${PgTypes.timestamp(new Date())}
                  WHERE id = ${newSession.session.id}`;
              }
            }),
          );
        }
      }
    }),
  },
  advanced: {
    // Better Auth would compare its fields with the live tables at the first
    // request, and refuse every request after a difference. A test does it.
    database: { validateSchema: false },
    ipAddress: {
      // SECURITY (NEVR-604 defect 3): the rate limiter keys on these headers,
      // which are only trustworthy when the deployment actually sits behind a
      // matching trusted proxy (TRUSTED_PROXIES; loopback + RFC1918 by
      // default). With NO proxy in front, a client can rotate
      // X-Forwarded-For to mint fresh buckets and sidestep the 3/min sign-up
      // limit — the limiter is effective against enumeration only behind a
      // proxy that overwrites these headers. Direct-exposure deployments must
      // front the API with one (or accept that the limit is advisory).
      // cf-connecting-ip is set by Cloudflare, which strips client-supplied
      // values, so it stays unconditionally.
      ipAddressHeaders: ["cf-connecting-ip", "x-forwarded-for"],
      trustedProxies: trustedProxies(),
    },
    defaultCookieAttributes: {
      // For cross-subdomain auth with HTTPS, use sameSite: "none" with secure: true
      // For same-domain or HTTP deployments, use sameSite: "lax" with secure: false
      sameSite: isCrossSubdomain && isHttps ? "none" : "lax",
      secure: isCrossSubdomain && isHttps, // must be true when sameSite is "none"
      partitioned: isCrossSubdomain && isHttps,
      domain: process.env.COOKIE_DOMAIN || undefined, // Optional: e.g., ".andrej.com" for explicit cross-subdomain cookies
    },
  },
});

/** Asks as the request itself will: a cookie, a bearer token or an API key.
 * The session is not in a `before` hook yet. An error is not a "no". */
async function isGuest(headers = new Headers()): Promise<boolean> {
  const session = await auth.api.getSession({
    headers,
    query: { disableRefresh: true },
  });
  return (session?.user as UserWithAnonymous | undefined)?.isAnonymous === true;
}
