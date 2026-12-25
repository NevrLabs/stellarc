import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { validator } from "hono-openapi";
import * as v from "valibot";
import { runSql } from "../database/effect-sql";
import createLabel from "../label/controllers/create-label";
import {
  listAccessibleResourceIds,
  requireResourcePrivilege,
} from "../resource-access";
import createTask from "../task/controllers/create-task";
import updateTaskAssignee from "../task/controllers/update-task-assignee";
import { fetchPublic } from "../utils/assert-public-destination";
import { organizationAccess } from "../utils/organization-access-middleware";
import { hasOrganizationPermission } from "../utils/require-organization-permission";
import { decryptAiSecret, encryptAiSecret } from "./secrets";

const commandSchema = v.object({
  message: v.string(),
  actions: v.optional(
    v.array(
      v.variant("type", [
        v.object({
          type: v.literal("assign_task"),
          taskId: v.string(),
          assigneeId: v.nullable(v.string()),
        }),
        v.object({
          type: v.literal("add_label"),
          taskId: v.string(),
          labelName: v.string(),
          color: v.optional(v.string()),
        }),
        v.object({
          type: v.literal("create_task"),
          boardId: v.string(),
          title: v.string(),
          description: v.optional(v.string(), ""),
          status: v.optional(v.string(), "to-do"),
          priority: v.optional(v.string(), "no-priority"),
          assigneeId: v.optional(v.nullable(v.string())),
        }),
      ]),
    ),
    [],
  ),
});

type Variables = {
  userId: string;
  organizationId: string;
  apiKey?: { id: string };
};

const PROVIDER_TIMEOUT_MS = 300_000;

type ProviderConfig = {
  apiKey: string;
  baseUrl: string;
  model: string;
};

const instanceUrl = () =>
  (process.env.AI_API_URL || "https://aiproxy.entelechia.cloud/v1").replace(
    /\/$/,
    "",
  );

/**
 * The instance's own key, for the instance's provider only: an organization
 * that names another address brings a key for it.
 */
function instanceKey(organizationUrl: string | null | undefined) {
  if (organizationUrl && organizationUrl.replace(/\/$/, "") !== instanceUrl())
    return undefined;
  return process.env.AI_API_KEY || process.env.AIPROXY_API_KEY;
}

/**
 * Organization configuration wins over the instance-wide env fallback so a
 * self-hosted deployment can keep working without per-org setup.
 */
async function resolveProviderConfig(
  organizationId: string,
): Promise<ProviderConfig | null> {
  const [row] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        baseUrl: string | null;
        model: string | null;
        apiKey: string | null;
      }>`SELECT ai_provider_base_url AS "baseUrl", ai_provider_model AS model,
          ai_provider_api_key AS "apiKey"
        FROM organization WHERE id = ${organizationId} LIMIT 1`,
    ),
  );

  const apiKey =
    (row?.apiKey ? decryptAiSecret(row.apiKey) : null) ||
    instanceKey(row?.baseUrl);
  if (!apiKey) return null;

  return {
    apiKey,
    baseUrl: row?.baseUrl ? row.baseUrl.replace(/\/$/, "") : instanceUrl(),
    model: row?.model || process.env.AI_MODEL || "gpt-4o-mini",
  };
}

async function settings(organizationId: string, userId: string) {
  const [row] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        enabled: boolean;
        defaultTokenLimit: number;
        defaultCharacterLimit: number;
        providerBaseUrl: string | null;
        providerModel: string | null;
        providerApiKey: string | null;
        memberTokenLimit: number | null;
        memberCharacterLimit: number | null;
      }>`SELECT organization.ai_enabled AS enabled,
          organization.ai_default_token_limit AS "defaultTokenLimit",
          organization.ai_default_character_limit AS "defaultCharacterLimit",
          organization.ai_provider_base_url AS "providerBaseUrl",
          organization.ai_provider_model AS "providerModel",
          organization.ai_provider_api_key AS "providerApiKey",
          member.ai_token_limit AS "memberTokenLimit",
          member.ai_character_limit AS "memberCharacterLimit"
        FROM organization JOIN organization_member member
          ON member.organization_id = organization.id
            AND member.user_id = ${userId}
        WHERE organization.id = ${organizationId}
        LIMIT 1`,
    ),
  );
  if (!row) throw new HTTPException(404, { message: "Organization not found" });
  const { providerApiKey, ...rest } = row;
  return {
    ...rest,
    effectiveTokenLimit: row.memberTokenLimit ?? row.defaultTokenLimit,
    effectiveCharacterLimit:
      row.memberCharacterLimit ?? row.defaultCharacterLimit,
    // Never expose the stored key; only whether one is usable.
    providerApiKeySet: Boolean(providerApiKey),
    configured: Boolean(providerApiKey || instanceKey(row.providerBaseUrl)),
  };
}

/** What the provider is told: only boards that the user may see, and tasks on
 * them. */
async function buildContext(
  organizationId: string,
  userId: string,
  taskId?: string,
) {
  const all = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string; name: string }>`SELECT id, name FROM board
        WHERE organization_id = ${organizationId}`,
    ),
  );
  const visible = await listAccessibleResourceIds({
    organizationId,
    resourceType: "board",
    userId,
    resourceIds: all.map((board) => board.id),
  });
  const boards = all.filter((board) => visible.includes(board.id));

  const [members, labels, tasks] = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      Effect.all([
        sql<{ id: string; name: string }>`SELECT "user".id, "user".name
          FROM organization_member member
            JOIN "user" ON member.user_id = "user".id
          WHERE member.organization_id = ${organizationId}`,
        sql<{ name: string; color: string }>`SELECT name, color FROM label
          WHERE organization_id = ${organizationId} AND task_id IS NULL`,
        sql<{
          id: string;
          number: number | null;
          title: string;
          status: string;
          assigneeId: string | null;
          boardId: string;
        }>`SELECT id, number, title, status, assignee_id AS "assigneeId",
            board_id AS "boardId"
          FROM task
          WHERE board_id = ANY(${visible})
            ${taskId ? sql`AND id = ${taskId}` : sql``}
          LIMIT 100`,
      ]),
    ),
  );
  return { boards, members, labels, tasks };
}

/** The board, if it is the organization's and the user may edit it. */
async function mayEditBoard(
  board: { id: string; organizationId: string } | undefined,
  organizationId: string,
  userId: string,
) {
  return (
    board?.organizationId === organizationId &&
    (await requireResourcePrivilege({
      organizationId,
      resourceType: "board",
      resourceId: board.id,
      userId,
      required: "edit",
    }))
  );
}

async function isMember(organizationId: string, userId: string) {
  const [member] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM organization_member
        WHERE organization_id = ${organizationId} AND user_id = ${userId}
        LIMIT 1`,
    ),
  );
  return member !== undefined;
}

async function callProvider(
  message: string,
  context: unknown,
  tokenLimit: number,
  provider: ProviderConfig,
) {
  const url = `${provider.baseUrl}/chat/completions`;
  const request = {
    method: "POST",
    headers: {
      Authorization: `Bearer ${provider.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: provider.model,
      temperature: 0,
      max_tokens: tokenLimit,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            "You are Kaneo's organization assistant. Return JSON only: {message:string,actions:array}. Allowed actions: assign_task(taskId,assigneeId|null), add_label(taskId,labelName,color), create_task(boardId,title,description,status,priority,assigneeId|null). Use only IDs/names in CONTEXT. Never invent IDs. Only propose actions explicitly requested by the user.",
        },
        { role: "system", content: `CONTEXT=${JSON.stringify(context)}` },
        { role: "user", content: message },
      ],
    }),
  };
  // The platform's owner chose the instance's address, and it may be internal.
  const response =
    provider.baseUrl === instanceUrl()
      ? await fetch(url, request)
      : await fetchPublic(
          url,
          "AI provider",
          request,
          PROVIDER_TIMEOUT_MS,
        ).catch((cause) => {
          throw new HTTPException(502, {
            message: "AI provider request failed",
            cause,
          });
        });
  if (!response.ok) {
    throw new HTTPException(502, { message: "AI provider request failed" });
  }
  const responseText = await response.text().catch((cause) => {
    throw new HTTPException(502, {
      message: "AI provider request failed",
      cause,
    });
  });
  let payload: { choices?: Array<{ message?: { content?: string } }> };
  try {
    payload = JSON.parse(responseText);
  } catch {
    // Some compatible proxies append a second JSON diagnostics object. Parse
    // the first complete object rather than failing an otherwise valid reply.
    let depth = 0;
    let end = -1;
    let quoted = false;
    let escaped = false;
    for (let index = 0; index < responseText.length; index += 1) {
      const char = responseText[index];
      if (escaped) escaped = false;
      else if (char === "\\" && quoted) escaped = true;
      else if (char === '"') quoted = !quoted;
      else if (!quoted && char === "{") depth += 1;
      else if (!quoted && char === "}" && --depth === 0) {
        end = index + 1;
        break;
      }
    }
    if (end < 0)
      throw new HTTPException(502, {
        message: "AI provider returned invalid JSON",
      });
    payload = JSON.parse(responseText.slice(0, end));
  }
  const raw = payload.choices?.[0]?.message?.content;
  if (!raw)
    throw new HTTPException(502, { message: "AI returned no response" });
  try {
    return v.parse(commandSchema, JSON.parse(raw));
  } catch {
    throw new HTTPException(502, { message: "AI returned invalid commands" });
  }
}

const ai = new Hono<{ Variables: Variables }>()
  .get(
    "/organization/:organizationId/settings",
    validator("param", v.object({ organizationId: v.string() })),
    organizationAccess.fromParam("organizationId"),
    async (c) =>
      c.json(
        await settings(c.req.valid("param").organizationId, c.get("userId")),
      ),
  )
  .patch(
    "/organization/:organizationId/settings",
    validator("param", v.object({ organizationId: v.string() })),
    validator(
      "json",
      v.object({
        enabled: v.optional(v.boolean()),
        defaultTokenLimit: v.optional(
          v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(32768)),
        ),
        defaultCharacterLimit: v.optional(
          v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100000)),
        ),
        providerBaseUrl: v.optional(v.nullable(v.string())),
        providerModel: v.optional(v.nullable(v.string())),
        // null clears the stored key and falls back to instance env config.
        providerApiKey: v.optional(v.nullable(v.string())),
      }),
    ),
    organizationAccess.fromParam("organizationId"),
    async (c) => {
      if (
        !(await hasOrganizationPermission(c, {
          organization: ["manage_settings"],
        }))
      )
        throw new HTTPException(403, { message: "Forbidden" });
      const input = c.req.valid("json");
      const trimmedKey = input.providerApiKey?.trim();
      const changes = {
        ...(input.enabled !== undefined && { ai_enabled: input.enabled }),
        ...(input.defaultTokenLimit !== undefined && {
          ai_default_token_limit: input.defaultTokenLimit,
        }),
        ...(input.defaultCharacterLimit !== undefined && {
          ai_default_character_limit: input.defaultCharacterLimit,
        }),
        ...(input.providerBaseUrl !== undefined && {
          ai_provider_base_url: input.providerBaseUrl?.trim() || null,
        }),
        ...(input.providerModel !== undefined && {
          ai_provider_model: input.providerModel?.trim() || null,
        }),
        ...(input.providerApiKey !== undefined && {
          ai_provider_api_key: trimmedKey ? encryptAiSecret(trimmedKey) : null,
        }),
      };
      // The stored key was given for the old address, and nobody may read it:
      // another address would be sent it.
      const forgetKey =
        input.providerBaseUrl !== undefined &&
        input.providerApiKey === undefined;
      // The route answers 500 to an empty change.
      if (Object.keys(changes).length === 0)
        throw new Error("No values to set");
      await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql`UPDATE organization SET ${sql.update(changes)}${
            forgetKey
              ? sql`, ai_provider_api_key = CASE WHEN ai_provider_base_url
                  IS NOT DISTINCT FROM ${changes.ai_provider_base_url}::text
                  THEN ai_provider_api_key END`
              : sql``
          }
            WHERE id = ${c.req.valid("param").organizationId}`,
        ),
      );
      // Re-read through settings() so the response never carries the secret.
      return c.json(
        await settings(c.req.valid("param").organizationId, c.get("userId")),
      );
    },
  )
  .patch(
    "/organization/:organizationId/members/:memberId/limits",
    validator(
      "param",
      v.object({ organizationId: v.string(), memberId: v.string() }),
    ),
    validator(
      "json",
      v.object({
        tokenLimit: v.nullable(
          v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(32768)),
        ),
        characterLimit: v.nullable(
          v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100000)),
        ),
      }),
    ),
    organizationAccess.fromParam("organizationId"),
    async (c) => {
      if (
        !(await hasOrganizationPermission(c, {
          organization: ["manage_members"],
        }))
      )
        throw new HTTPException(403, { message: "Forbidden" });
      const { organizationId, memberId } = c.req.valid("param");
      const input = c.req.valid("json");
      const [updated] = await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql<{
            id: string;
            organizationId: string;
            userId: string;
            role: string;
            aiTokenLimit: number | null;
            aiCharacterLimit: number | null;
            joinedAt: Date;
          }>`UPDATE organization_member
            SET ai_token_limit = ${input.tokenLimit},
              ai_character_limit = ${input.characterLimit}
            WHERE organization_id = ${organizationId} AND id = ${memberId}
            RETURNING id, organization_id AS "organizationId",
              user_id AS "userId", role, ai_token_limit AS "aiTokenLimit",
              ai_character_limit AS "aiCharacterLimit",
              joined_at AS "joinedAt"`,
        ),
      );
      if (!updated)
        throw new HTTPException(404, { message: "Member not found" });
      return c.json(updated);
    },
  )
  .post(
    "/organization/:organizationId/chat",
    validator("param", v.object({ organizationId: v.string() })),
    validator(
      "json",
      v.object({
        message: v.pipe(v.string(), v.trim(), v.minLength(1)),
        taskId: v.optional(v.string()),
      }),
    ),
    organizationAccess.fromParam("organizationId"),
    async (c) => {
      const organizationId = c.req.valid("param").organizationId;
      const userId = c.get("userId");
      const input = c.req.valid("json");
      const limits = await settings(organizationId, userId);
      if (!limits.enabled)
        throw new HTTPException(503, { message: "AI is disabled" });
      if (input.message.length > limits.effectiveCharacterLimit)
        throw new HTTPException(400, {
          message: "Message exceeds your character limit",
        });
      let result: v.InferOutput<typeof commandSchema>;
      try {
        const provider = await resolveProviderConfig(organizationId);
        if (!provider)
          throw new HTTPException(503, { message: "AI is not configured" });
        const context = await buildContext(
          organizationId,
          userId,
          input.taskId,
        );
        result = await callProvider(
          input.message,
          context,
          limits.effectiveTokenLimit,
          provider,
        );
      } catch (error) {
        console.error("[ai-chat] failed", error);
        throw error;
      }
      const executed: Array<Record<string, unknown>> = [];
      for (const action of result.actions) {
        if (action.type === "create_task") {
          if (!(await hasOrganizationPermission(c, { task: ["create"] })))
            throw new HTTPException(403, { message: "Forbidden" });
          const [board] = await runSql(
            Effect.flatMap(
              SqlClient,
              (sql) => sql<{ id: string; organizationId: string }>`
                SELECT id, organization_id AS "organizationId" FROM board
                WHERE id = ${action.boardId} LIMIT 1`,
            ),
          );
          if (!(await mayEditBoard(board, organizationId, userId)))
            throw new HTTPException(404, { message: "Board not found" });
          if (action.assigneeId) {
            if (!(await hasOrganizationPermission(c, { task: ["assign"] })))
              throw new HTTPException(403, { message: "Forbidden" });
            if (!(await isMember(organizationId, action.assigneeId)))
              throw new HTTPException(404, { message: "Assignee not found" });
          }
          const created = await createTask({
            boardId: action.boardId,
            currentUserId: userId,
            userId: action.assigneeId ?? undefined,
            title: action.title,
            description: action.description,
            status: action.status,
            priority: action.priority,
          });
          executed.push({
            ...action,
            taskId: created.id,
            number: created.number,
          });
          continue;
        }
        const [taskBoard] = await runSql(
          Effect.flatMap(
            SqlClient,
            (sql) => sql<{ id: string; organizationId: string }>`
              SELECT board.id, board.organization_id AS "organizationId"
              FROM task JOIN board ON task.board_id = board.id
              WHERE task.id = ${action.taskId} LIMIT 1`,
          ),
        );
        if (!(await mayEditBoard(taskBoard, organizationId, userId)))
          throw new HTTPException(404, { message: "Task not found" });
        if (action.type === "assign_task") {
          if (!(await hasOrganizationPermission(c, { task: ["assign"] })))
            throw new HTTPException(403, { message: "Forbidden" });
          if (action.assigneeId) {
            if (!(await isMember(organizationId, action.assigneeId)))
              throw new HTTPException(404, { message: "Assignee not found" });
          }
          await updateTaskAssignee({
            id: action.taskId,
            userId: action.assigneeId ?? null,
            teamId: null,
            currentUserId: userId,
            organizationId,
          });
          executed.push(action);
        } else {
          if (!(await hasOrganizationPermission(c, { task: ["update"] })))
            throw new HTTPException(403, { message: "Forbidden" });
          const [template] = await runSql(
            Effect.flatMap(
              SqlClient,
              (sql) => sql<{ color: string }>`SELECT color FROM label
                WHERE organization_id = ${organizationId}
                  AND name = ${action.labelName} AND task_id IS NULL
                LIMIT 1`,
            ),
          );
          const color = template?.color ?? action.color ?? "#6b7280";
          if (
            !template &&
            !(await hasOrganizationPermission(c, { label: ["create"] }))
          )
            throw new HTTPException(403, { message: "Cannot create labels" });
          if (!template)
            await createLabel(
              action.labelName,
              color,
              undefined,
              organizationId,
              userId,
            );
          await createLabel(
            action.labelName,
            color,
            action.taskId,
            organizationId,
            userId,
          );
          executed.push({ ...action, color });
        }
      }
      return c.json({
        message: result.message,
        actions: executed,
        limits: {
          tokenLimit: limits.effectiveTokenLimit,
          characterLimit: limits.effectiveCharacterLimit,
        },
      });
    },
  );

export default ai;
