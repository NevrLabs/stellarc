import { createHash, randomBytes } from "node:crypto";
import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../database/effect-sql";

/*
 * Agents are first-class members: a human user and an agent user are treated
 * identically, and access is decided by the member's ROLE via
 * `resource-access.ts` — not by what kind of principal is asking.
 *
 * This used to be a hardcoded allowlist that capped agents at
 * board/task read+create+update, label read and organization read. That
 * silently denied an agent things its own role permits (deleting a task,
 * managing labels, anything team-scoped) even when it was an organization
 * owner. The vocabulary below is therefore descriptive, not restrictive: it
 * lists the resources and actions that exist so a typo is still rejected, and
 * every action a role can perform is available to an agent holding that role.
 */
export const RESOURCE_ACTIONS = ["read", "create", "update", "delete"] as const;
export const KNOWN_RESOURCES = [
  "board",
  "task",
  "label",
  "organization",
  "team",
  "milestone",
  "comment",
] as const;
const MAX_EXPIRY_DAYS = 365;

type AgentMetadata = {
  type: "agent";
  organizationId: string;
  createdBy: string;
  agentUserId: string;
};

function metadata(row: { metadata: string | null }): AgentMetadata | null {
  try {
    const value = JSON.parse(row.metadata ?? "null") as Partial<AgentMetadata>;
    return value.type === "agent" && typeof value.organizationId === "string"
      ? (value as AgentMetadata)
      : null;
  } catch {
    return null;
  }
}

async function requireAdmin(userId: string, organizationId: string) {
  const [member] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ role: string }>`SELECT role FROM organization_member
        WHERE user_id = ${userId} AND organization_id = ${organizationId}
        LIMIT 1`,
    ),
  );
  if (!member || !["owner", "admin"].includes(member.role)) {
    throw new HTTPException(403, {
      message: "Organization admin access required",
    });
  }
}

export function validatePermissions(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HTTPException(400, {
      message: "Explicit permissions are required",
    });
  }
  const result: Record<string, string[]> = {};
  for (const [resource, actions] of Object.entries(
    value as Record<string, unknown>,
  )) {
    if (
      !(KNOWN_RESOURCES as readonly string[]).includes(resource) ||
      !Array.isArray(actions) ||
      actions.length === 0 ||
      actions.some(
        (action) =>
          typeof action !== "string" ||
          !(RESOURCE_ACTIONS as readonly string[]).includes(action),
      )
    ) {
      throw new HTTPException(400, {
        message: `Invalid agent permission: ${resource}`,
      });
    }
    result[resource] = [...new Set(actions as string[])];
  }
  if (Object.keys(result).length === 0)
    throw new HTTPException(400, {
      message: "At least one permission is required",
    });
  return result;
}

const agent = new Hono<{ Variables: { userId: string } }>();

agent.get("/", async (c) => {
  const organizationId = c.req.query("organizationId");
  if (!organizationId)
    throw new HTTPException(400, { message: "organizationId is required" });
  await requireAdmin(c.get("userId"), organizationId);
  const rows = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        id: string;
        name: string | null;
        start: string | null;
        enabled: boolean | null;
        expiresAt: Date | null;
        createdAt: Date;
        permissions: string | null;
        metadata: string | null;
      }>`SELECT id, name, start, enabled, expires_at AS "expiresAt",
          created_at AS "createdAt", permissions, metadata
        FROM apikey ORDER BY created_at DESC`,
    ),
  );
  return c.json(
    rows
      .filter((row) => metadata(row)?.organizationId === organizationId)
      .map((row) => ({
        id: row.id,
        name: row.name,
        start: row.start,
        enabled: row.enabled,
        expiresAt: row.expiresAt,
        createdAt: row.createdAt,
        permissions: row.permissions ? JSON.parse(row.permissions) : {},
        type: "agent" as const,
      })),
  );
});

agent.post("/", async (c) => {
  const body = await c.req.json<Record<string, unknown>>();
  const organizationId =
    typeof body.organizationId === "string" ? body.organizationId : "";
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const expiresAt =
    typeof body.expiresAt === "string" ? new Date(body.expiresAt) : null;
  const userId = c.get("userId");
  if (
    !organizationId ||
    name.length < 3 ||
    !expiresAt ||
    Number.isNaN(expiresAt.getTime()) ||
    expiresAt <= new Date() ||
    expiresAt.getTime() > Date.now() + MAX_EXPIRY_DAYS * 86400000
  ) {
    throw new HTTPException(400, {
      message: "Name and an expiry within 365 days are required",
    });
  }
  await requireAdmin(userId, organizationId);
  const permissions = validatePermissions(body.permissions);
  const secret = `kaneo_agent_${randomBytes(32).toString("base64url")}`;
  const now = PgTypes.timestamp(new Date());
  const agentUserId = createId();
  const keyId = createId();
  const start = secret.slice(0, 16);
  await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO "user" (id, name, email, email_verified, role)
            VALUES (${agentUserId}, ${name},
              ${`agent-${agentUserId}@agents.invalid`}, false, 'agent')`;
          yield* sql`INSERT INTO organization_member
              (id, organization_id, user_id, role, joined_at)
            VALUES (${createId()}, ${organizationId}, ${agentUserId}, 'member',
              ${now})`;
          yield* sql`INSERT INTO apikey (id, name, start, reference_id, key,
              enabled, expires_at, created_at, updated_at, permissions, metadata)
            VALUES (${keyId}, ${name}, ${start}, ${agentUserId},
              ${createHash("sha256").update(secret).digest("base64url")},
              true, ${expiresAt.toISOString()}, ${now}, ${now},
              ${JSON.stringify(permissions)},
              ${JSON.stringify({
                type: "agent",
                organizationId,
                createdBy: userId,
                agentUserId,
              } satisfies AgentMetadata)})`;
        }),
      ),
    ),
  );
  return c.json(
    {
      id: keyId,
      name,
      key: secret,
      start,
      expiresAt,
      permissions,
      type: "agent",
    },
    201,
  );
});

agent.delete("/:id", async (c) => {
  const [row] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string; metadata: string | null }>`
        SELECT id, metadata FROM apikey WHERE id = ${c.req.param("id")} LIMIT 1`,
    ),
  );
  const agentMetadata = row && metadata(row);
  if (!row || !agentMetadata)
    throw new HTTPException(404, { message: "Agent not found" });
  await requireAdmin(c.get("userId"), agentMetadata.organizationId);
  await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM apikey WHERE id = ${row.id}`;
          if (agentMetadata.agentUserId) {
            yield* sql`DELETE FROM "user"
              WHERE id = ${agentMetadata.agentUserId}`;
          }
        }),
      ),
    ),
  );
  return c.json({ success: true });
});

export default agent;
