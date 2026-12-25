import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describeRoute, resolver, validator } from "hono-openapi";
import * as v from "valibot";
import { publishEvent } from "../events";
import {
  deleteIntegration,
  findIntegration,
  saveIntegration,
  updateIntegration,
} from "../plugins/integration-rows";
import {
  normalizeTelegramConfig,
  telegramEventsSchema,
  validateTelegramConfig,
} from "../plugins/telegram/config";
import { telegramIntegrationSchema } from "../schemas";
import { organizationAccess } from "../utils/organization-access-middleware";
import { requireOrganizationPermission } from "../utils/require-organization-permission";
import {
  buildNextTelegramConfigFromPatch,
  getTelegramIntegration,
  parseTelegramIntegrationConfig,
  telegramIntegrationPatchBodySchema,
  toResponse,
} from "./controllers/telegram-controller";

function safePublishIntegrationEvent(
  eventName:
    | "integration.created"
    | "integration.updated"
    | "integration.deleted",
  data: {
    boardId: string;
    userId: string;
    integrationType: "telegram";
    integrationId: string;
    apiKeyId?: string;
  },
) {
  void publishEvent(eventName, data).catch((error) => {
    console.error(`Failed to publish ${eventName}:`, error);
  });
}

const telegramIntegration = new Hono<{
  Variables: {
    userId: string;
    organizationId: string;
    apiKey?: {
      id: string;
      userId: string;
      enabled: boolean;
    };
  };
}>();

telegramIntegration
  .get(
    "/board/:boardId",
    describeRoute({
      operationId: "getTelegramIntegration",
      tags: ["Telegram"],
      description: "Get Telegram integration for a board",
      responses: {
        200: {
          description: "Telegram integration details",
          content: {
            "application/json": { schema: resolver(telegramIntegrationSchema) },
          },
        },
        404: {
          description: "Telegram integration not found",
        },
      },
    }),
    validator("param", v.object({ boardId: v.string() })),
    organizationAccess.fromBoard("boardId"),
    async (c) => {
      const { boardId } = c.req.valid("param");
      const integration = await getTelegramIntegration(boardId);
      return c.json(integration);
    },
  )
  .post(
    "/board/:boardId",
    describeRoute({
      operationId: "createTelegramIntegration",
      tags: ["Telegram"],
      description: "Create or replace a Telegram integration for a board",
      responses: {
        200: {
          description: "Telegram integration created successfully",
          content: {
            "application/json": { schema: resolver(telegramIntegrationSchema) },
          },
        },
      },
    }),
    validator("param", v.object({ boardId: v.string() })),
    validator(
      "json",
      v.object({
        botToken: v.pipe(v.string(), v.minLength(1)),
        chatId: v.pipe(v.string(), v.minLength(1)),
        threadId: v.optional(v.number()),
        chatLabel: v.optional(v.string()),
        events: v.optional(telegramEventsSchema),
      }),
    ),
    organizationAccess.fromBoard("boardId"),
    requireOrganizationPermission({ organization: ["manage_settings"] }),
    async (c) => {
      const { boardId } = c.req.valid("param");
      const body = c.req.valid("json");

      const config = normalizeTelegramConfig({
        botToken: body.botToken,
        chatId: body.chatId,
        threadId: body.threadId,
        chatLabel: body.chatLabel,
        events: body.events,
      });

      const validation = validateTelegramConfig(config);
      if (!validation.valid) {
        throw new HTTPException(400, {
          message: validation.errors?.join(", ") ?? "Invalid config",
        });
      }

      const priorIntegration = await findIntegration(boardId, "telegram");

      await saveIntegration(boardId, "telegram", config, { activate: false });

      const integration = await getTelegramIntegration(boardId);
      if (!integration) {
        throw new HTTPException(500, {
          message: "Failed to load Telegram integration after save",
        });
      }

      const apiKey = c.get("apiKey");
      safePublishIntegrationEvent(
        priorIntegration ? "integration.updated" : "integration.created",
        {
          boardId,
          userId: c.get("userId"),
          integrationType: "telegram",
          integrationId: integration.id,
          ...(apiKey?.id ? { apiKeyId: apiKey.id } : {}),
        },
      );

      return c.json(integration);
    },
  )
  .patch(
    "/board/:boardId",
    describeRoute({
      operationId: "updateTelegramIntegration",
      tags: ["Telegram"],
      description: "Update Telegram integration settings",
      responses: {
        200: {
          description: "Telegram integration updated successfully",
          content: {
            "application/json": { schema: resolver(telegramIntegrationSchema) },
          },
        },
      },
    }),
    validator("param", v.object({ boardId: v.string() })),
    validator("json", telegramIntegrationPatchBodySchema),
    organizationAccess.fromBoard("boardId"),
    requireOrganizationPermission({ organization: ["manage_settings"] }),
    async (c) => {
      const { boardId } = c.req.valid("param");
      const body = c.req.valid("json");

      const existing = await findIntegration(boardId, "telegram");

      if (!existing) {
        throw new HTTPException(404, {
          message: "Telegram integration not found",
        });
      }

      const currentConfig = parseTelegramIntegrationConfig(existing);
      const nextConfig = normalizeTelegramConfig(
        buildNextTelegramConfigFromPatch(body, currentConfig),
      );

      const resolvedIsActive =
        body.isActive !== undefined
          ? body.isActive
          : (existing.isActive ?? true);

      if (
        JSON.stringify(currentConfig) === JSON.stringify(nextConfig) &&
        resolvedIsActive === (existing.isActive ?? true)
      ) {
        return c.json(toResponse(existing));
      }

      const validation = validateTelegramConfig(nextConfig);
      if (!validation.valid) {
        throw new HTTPException(400, {
          message: validation.errors?.join(", ") ?? "Invalid config",
        });
      }

      await updateIntegration(existing.id, {
        config: nextConfig,
        isActive: resolvedIsActive,
      });

      const integration = await getTelegramIntegration(boardId);
      if (!integration) {
        throw new HTTPException(500, {
          message: "Failed to load Telegram integration after update",
        });
      }

      const apiKey = c.get("apiKey");
      safePublishIntegrationEvent("integration.updated", {
        boardId,
        userId: c.get("userId"),
        integrationType: "telegram",
        integrationId: integration.id,
        ...(apiKey?.id ? { apiKeyId: apiKey.id } : {}),
      });

      return c.json(integration);
    },
  )
  .delete(
    "/board/:boardId",
    describeRoute({
      operationId: "deleteTelegramIntegration",
      tags: ["Telegram"],
      description: "Delete Telegram integration for a board",
      responses: {
        200: {
          description: "Telegram integration deleted successfully",
          content: {
            "application/json": {
              schema: resolver(v.object({ success: v.boolean() })),
            },
          },
        },
      },
    }),
    validator("param", v.object({ boardId: v.string() })),
    organizationAccess.fromBoard("boardId"),
    requireOrganizationPermission({ organization: ["manage_settings"] }),
    async (c) => {
      const { boardId } = c.req.valid("param");

      const existing = await findIntegration(boardId, "telegram");

      if (!existing) {
        throw new HTTPException(404, {
          message: "Telegram integration not found",
        });
      }

      await deleteIntegration(existing.id);

      const apiKey = c.get("apiKey");
      safePublishIntegrationEvent("integration.deleted", {
        boardId,
        userId: c.get("userId"),
        integrationType: "telegram",
        integrationId: existing.id,
        ...(apiKey?.id ? { apiKeyId: apiKey.id } : {}),
      });

      return c.json({ success: true });
    },
  );

export default telegramIntegration;
