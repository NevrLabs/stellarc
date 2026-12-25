import { APIError } from "better-auth/api";
import { auth } from "./auth";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "./database/effect-sql";
import { decided, RoleRow } from "./utils/decided";
import { verifyApiKey } from "./utils/verify-api-key";

/**
 * Principal resolution for the Effect-native Stellarc modules. Same rules as
 * authenticateApiRequest (bearer api-key → bearer session → x-api-key →
 * cookie session), without a Hono Context.
 */
export type StellarcPrincipal = {
  userId: string;
  userRole: string | null;
  apiKey: {
    id: string;
    permissions: Record<string, string[]> | null;
    metadata: Record<string, unknown> | null;
  } | null;
};

async function session(headers: Headers) {
  try {
    return await auth.api.getSession({ headers });
  } catch (error) {
    if (error instanceof APIError) return null;
    throw error;
  }
}

/** From the database: a session cookie caches the role for minutes. */
async function roleOf(userId: string) {
  const [row] = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        RoleRow,
        sql`SELECT role FROM "user" WHERE id = ${userId} LIMIT 1`,
      ),
    ),
  );
  return row?.role ?? null;
}

async function fromKey(raw: string): Promise<StellarcPrincipal | null> {
  const result = await verifyApiKey(raw);
  if (!result?.valid || !result.key) return null;
  return {
    userId: result.key.userId,
    userRole: await roleOf(result.key.userId),
    apiKey: {
      id: result.key.id,
      permissions: result.key.permissions,
      metadata: result.key.metadata,
    },
  };
}

/** Returns null when unauthenticated; "malformed" for a bad bearer header. */
export async function resolvePrincipal(
  headers: Headers,
): Promise<StellarcPrincipal | null | "malformed"> {
  const authz = headers.get("authorization");
  let token: string | null = null;
  if (authz && /^Bearer\b/i.test(authz)) {
    const m = authz.match(/^Bearer\s+(\S+)$/i);
    if (!m) return "malformed";
    token = m[1];
  }
  const apiKeyHeader = headers.get("x-api-key")?.trim();
  if (!token && apiKeyHeader) return fromKey(apiKeyHeader);
  if (token) {
    const viaKey = await fromKey(token);
    if (viaKey) return viaKey;
    const bearerOnly = new Headers(headers);
    bearerOnly.delete("cookie");
    // Better Auth makes a session of this one, without the key's scope.
    bearerOnly.delete("x-api-key");
    const s = await session(bearerOnly);
    return s?.user
      ? {
          userId: s.user.id,
          userRole: await roleOf(s.user.id),
          apiKey: null,
        }
      : null;
  }
  const s = await session(headers);
  return s?.user
    ? {
        userId: s.user.id,
        userRole: await roleOf(s.user.id),
        apiKey: null,
      }
    : null;
}

/**
 * Domain ports for the Effect-native handlers: the same in-process event bus
 * and GitHub/Gitea label sync the legacy controllers use, so WS push,
 * notifications and integrations see native writes unchanged.
 */
import { publishEvent } from "./events";
import {
  removeLabelFromGitea,
  syncLabelToGitea,
} from "./plugins/gitea/utils/sync-label-to-gitea";
import {
  removeLabelFromGitHub,
  syncLabelToGitHub,
} from "./plugins/github/utils/sync-label-to-github";

export const domainPorts = {
  publish: (event: string, data: unknown) => publishEvent(event, data),
  labelSync: {
    upsert: async (taskId: string, name: string, color: string) => {
      await Promise.allSettled([
        syncLabelToGitHub(taskId, name, color),
        syncLabelToGitea(taskId, name, color),
      ]);
    },
    remove: async (taskId: string, name: string, alsoGitea: boolean) => {
      await Promise.allSettled([
        removeLabelFromGitHub(taskId, name),
        ...(alsoGitea ? [removeLabelFromGitea(taskId, name)] : []),
      ]);
    },
  },
};
