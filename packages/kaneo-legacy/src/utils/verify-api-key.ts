import { createHash } from "node:crypto";
import { PgTypes } from "@effect/sql-pg";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";
import { decided } from "./decided";

const Text = Schema.NullOr(Schema.String);
const Int = Schema.NullOr(Schema.Number);
const Time = Schema.NullOr(Schema.Date);
const ApiKeyRow = Schema.Struct({
  id: Schema.String,
  userId: Schema.String,
  name: Text,
  prefix: Text,
  start: Text,
  enabled: Schema.Boolean,
  expiresAt: Time,
  permissions: Text,
  refillInterval: Int,
  refillAmount: Int,
  lastRefillAt: Time,
  rateLimitEnabled: Schema.NullOr(Schema.Boolean),
  rateLimitTimeWindow: Int,
  rateLimitMax: Int,
  requestCount: Int,
  remaining: Int,
  lastRequest: Time,
  metadata: Text,
});

async function hashApiKey(key: string): Promise<string> {
  const hash = createHash("sha256").update(key).digest();
  return hash
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");
}

function parsePermissions(raw: string | null): Record<string, string[]> | null {
  if (raw === null) return null;

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return {};
  }

  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  const permissions: Record<string, string[]> = {};
  for (const [resource, actions] of Object.entries(
    value as Record<string, unknown>,
  )) {
    if (!Array.isArray(actions)) return {};
    if (actions.some((action) => typeof action !== "string")) return {};
    permissions[resource] = actions as string[];
  }
  return permissions;
}

/** The key, if it is on, has not run out and belongs to nobody who is banned:
 * a ban ends sessions, and a key must not outlive it. */
export async function verifyApiKey(key: string) {
  const hashedKey = await hashApiKey(key);

  const now = PgTypes.timestamp(new Date());
  const [apiKey] = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        ApiKeyRow,
        sql`SELECT id, coalesce(reference_id, user_id, '') AS "userId",
            name, prefix, start, enabled, expires_at AS "expiresAt", permissions,
            refill_interval AS "refillInterval",
            refill_amount AS "refillAmount", last_refill_at AS "lastRefillAt",
            rate_limit_enabled AS "rateLimitEnabled",
            rate_limit_time_window AS "rateLimitTimeWindow",
            rate_limit_max AS "rateLimitMax", request_count AS "requestCount",
            remaining, last_request AS "lastRequest", metadata
          FROM apikey
          WHERE key = ${hashedKey} AND enabled = true
            AND (expires_at IS NULL OR expires_at > ${now})
            AND NOT EXISTS (SELECT 1 FROM "user"
              WHERE "user".id = coalesce(apikey.reference_id, apikey.user_id)
                AND banned
                AND (ban_expires IS NULL OR ban_expires > ${now}))
          LIMIT 1`,
      ),
    ),
  );

  if (!apiKey) {
    return null;
  }

  return {
    valid: true,
    key: {
      id: apiKey.id,
      userId: apiKey.userId,
      name: apiKey.name,
      prefix: apiKey.prefix,
      start: apiKey.start,
      enabled: apiKey.enabled,
      expiresAt: apiKey.expiresAt,
      permissions: parsePermissions(apiKey.permissions),
      refillInterval: apiKey.refillInterval,
      refillAmount: apiKey.refillAmount,
      lastRefillAt: apiKey.lastRefillAt,
      rateLimitEnabled: apiKey.rateLimitEnabled,
      rateLimitTimeWindow: apiKey.rateLimitTimeWindow,
      rateLimitMax: apiKey.rateLimitMax,
      requestCount: apiKey.requestCount,
      remaining: apiKey.remaining,
      lastRequest: apiKey.lastRequest,
      metadata: apiKey.metadata
        ? (JSON.parse(apiKey.metadata) as Record<string, unknown>)
        : null,
    },
  };
}
