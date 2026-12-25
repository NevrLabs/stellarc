import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { Context } from "hono";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describeRoute, resolver, validator } from "hono-openapi";
import * as v from "valibot";
import { now } from "../../../kaneo/src/rows";
import { runSql } from "../database/effect-sql";
import {
  type GitHubConfig,
  validateGitHubConfig,
} from "../plugins/github/config";
import { handleGitHubWebhook } from "../plugins/github/webhook-handler";
import { githubIntegrationSchema } from "../schemas";
import { requireBoardsEdit } from "../task/board-access";
import { organizationAccess } from "../utils/organization-access-middleware";
import { requireOrganizationPermission } from "../utils/require-organization-permission";
import createGithubIntegration from "./controllers/create-github-integration";
import deleteGithubIntegration from "./controllers/delete-github-integration";
import getGithubIntegration from "./controllers/get-github-integration";
import { importIssues } from "./controllers/import-issues";
import listUserRepositories from "./controllers/list-user-repositories";
import verifyGithubInstallation from "./controllers/verify-github-installation";
import { reachableInstallations } from "./installations";
import { findGithubIntegration } from "./rows";

const githubAppInfoSchema = v.object({
  appName: v.nullable(v.string()),
});

const githubRepositorySchema = v.object({
  id: v.number(),
  name: v.string(),
  full_name: v.string(),
  owner: v.object({
    login: v.string(),
  }),
  private: v.boolean(),
  html_url: v.string(),
});

const verificationResultSchema = v.object({
  installed: v.boolean(),
  message: v.optional(v.string()),
});

const importResultSchema = v.object({
  imported: v.number(),
  skipped: v.number(),
  errors: v.optional(v.array(v.string())),
});

const githubIntegration = new Hono<{
  Variables: {
    userId: string;
    organizationId: string;
    apiKey?: {
      id: string;
      userId: string;
      enabled: boolean;
    };
  };
}>()
  .get(
    "/app-info",
    describeRoute({
      operationId: "getGitHubAppInfo",
      tags: ["GitHub"],
      description: "Get GitHub app configuration information",
      responses: {
        200: {
          description: "GitHub app information",
          content: {
            "application/json": { schema: resolver(githubAppInfoSchema) },
          },
        },
      },
    }),
    async (c) => {
      return c.json({
        appName: process.env.GITHUB_APP_NAME || null,
      });
    },
  )
  .get(
    "/repositories",
    describeRoute({
      operationId: "listGitHubRepositories",
      tags: ["GitHub"],
      description:
        "List the repositories of the GitHub accounts that your organizations are connected to",
      responses: {
        200: {
          description: "List of repositories",
          content: {
            "application/json": {
              schema: resolver(v.array(githubRepositorySchema)),
            },
          },
        },
      },
    }),
    async (c) => {
      const repositories = await listUserRepositories(
        await reachableInstallations(c),
      );
      return c.json(repositories);
    },
  )
  .post(
    "/verify",
    describeRoute({
      operationId: "verifyGitHubInstallation",
      tags: ["GitHub"],
      description: "Verify GitHub app installation for a repository",
      responses: {
        200: {
          description: "Verification result",
          content: {
            "application/json": { schema: resolver(verificationResultSchema) },
          },
        },
      },
    }),
    validator(
      "json",
      v.object({
        repositoryOwner: v.pipe(v.string(), v.minLength(1)),
        repositoryName: v.pipe(v.string(), v.minLength(1)),
      }),
    ),
    async (c) => {
      const { repositoryOwner, repositoryName } = c.req.valid("json");

      const verification = await verifyGithubInstallation({
        repositoryOwner,
        repositoryName,
        reachable: await reachableInstallations(c),
      });

      return c.json(verification);
    },
  )
  .get(
    "/board/:boardId",
    describeRoute({
      operationId: "getGitHubIntegration",
      tags: ["GitHub"],
      description: "Get GitHub integration for a board",
      responses: {
        200: {
          description: "GitHub integration details",
          content: {
            "application/json": { schema: resolver(githubIntegrationSchema) },
          },
        },
      },
    }),
    validator("param", v.object({ boardId: v.string() })),
    organizationAccess.fromBoard("boardId"),
    async (c) => {
      const { boardId } = c.req.valid("param");
      const integration = await getGithubIntegration(boardId);
      return c.json(integration);
    },
  )
  .post(
    "/board/:boardId",
    describeRoute({
      operationId: "createGitHubIntegration",
      tags: ["GitHub"],
      description: "Create a new GitHub integration for a board",
      responses: {
        200: {
          description: "Integration created successfully",
          content: {
            "application/json": { schema: resolver(githubIntegrationSchema) },
          },
        },
      },
    }),
    validator("param", v.object({ boardId: v.string() })),
    validator(
      "json",
      v.object({
        repositoryOwner: v.pipe(v.string(), v.minLength(1)),
        repositoryName: v.pipe(v.string(), v.minLength(1)),
      }),
    ),
    organizationAccess.fromBoard("boardId"),
    requireOrganizationPermission({ organization: ["manage_settings"] }),
    async (c) => {
      const { boardId } = c.req.valid("param");
      const { repositoryOwner, repositoryName } = c.req.valid("json");

      const integration = await createGithubIntegration({
        boardId,
        repositoryOwner,
        repositoryName,
      });

      return c.json(integration);
    },
  )
  .patch(
    "/board/:boardId",
    describeRoute({
      operationId: "updateGitHubIntegration",
      tags: ["GitHub"],
      description: "Update GitHub integration settings",
      responses: {
        200: {
          description: "Integration updated successfully",
          content: {
            "application/json": { schema: resolver(githubIntegrationSchema) },
          },
        },
        404: {
          description: "Integration not found",
          content: {
            "application/json": {
              schema: resolver(v.object({ error: v.string() })),
            },
          },
        },
      },
    }),
    validator("param", v.object({ boardId: v.string() })),
    validator(
      "json",
      v.object({
        isActive: v.optional(v.boolean()),
        commentTaskLinkOnGitHubIssue: v.optional(v.boolean()),
      }),
    ),
    organizationAccess.fromBoard("boardId"),
    requireOrganizationPermission({ organization: ["manage_settings"] }),
    async (c) => {
      const { boardId } = c.req.valid("param");
      const body = c.req.valid("json");

      const row = await findGithubIntegration(boardId);

      if (!row) {
        return c.json({ error: "Integration not found" }, 404);
      }

      let config: GitHubConfig;
      try {
        config = JSON.parse(row.config) as GitHubConfig;
      } catch {
        throw new HTTPException(500, { message: "Invalid integration config" });
      }

      if (body.commentTaskLinkOnGitHubIssue !== undefined) {
        config = {
          ...config,
          commentTaskLinkOnGitHubIssue: body.commentTaskLinkOnGitHubIssue,
        };
      }

      const validation = await validateGitHubConfig(config);
      if (!validation.valid) {
        throw new HTTPException(400, {
          message: validation.errors?.join(", ") ?? "Invalid config",
        });
      }

      await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql`UPDATE integration
            SET config = ${JSON.stringify(config)},
              is_active = ${body.isActive ?? row.isActive ?? true},
              updated_at = ${now()}
            WHERE id = ${row.id} AND board_id = ${boardId}`,
        ),
      );

      const updated = await getGithubIntegration(boardId);
      return c.json(updated, 200);
    },
  )
  .delete(
    "/board/:boardId",
    describeRoute({
      operationId: "deleteGitHubIntegration",
      tags: ["GitHub"],
      description: "Delete GitHub integration for a board",
      responses: {
        200: {
          description: "Integration deleted successfully",
          content: {
            "application/json": { schema: resolver(githubIntegrationSchema) },
          },
        },
      },
    }),
    validator("param", v.object({ boardId: v.string() })),
    organizationAccess.fromBoard("boardId"),
    requireOrganizationPermission({ organization: ["manage_settings"] }),
    async (c) => {
      const { boardId } = c.req.valid("param");
      const result = await deleteGithubIntegration(boardId);
      return c.json(result);
    },
  )
  .post(
    "/import-issues",
    describeRoute({
      operationId: "importGitHubIssues",
      tags: ["GitHub"],
      description: "Import GitHub issues as tasks",
      responses: {
        200: {
          description: "Issues imported successfully",
          content: {
            "application/json": { schema: resolver(importResultSchema) },
          },
        },
      },
    }),
    validator(
      "json",
      v.object({
        boardId: v.string(),
      }),
    ),
    async (c, next) => {
      const { boardId } = c.req.valid("json");

      const [board] = await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql<{ organizationId: string }>`
            SELECT organization_id AS "organizationId" FROM board
            WHERE id = ${boardId}`,
        ),
      );

      if (!board) {
        throw new HTTPException(404, { message: "Board not found" });
      }

      await requireBoardsEdit(c, board.organizationId, [boardId], {
        task: ["create"],
      });

      return next();
    },
    async (c) => {
      const { boardId } = c.req.valid("json");
      const result = await importIssues(boardId);
      return c.json(result);
    },
  );

export async function handleGithubWebhookRoute(c: Context) {
  const arrayBuffer = await c.req.arrayBuffer();
  const body = Buffer.from(arrayBuffer).toString("utf8");

  const signature = c.req.header("x-hub-signature-256");
  if (!signature) {
    return c.json({ error: "Missing signature" }, 400);
  }

  const eventName = c.req.header("x-github-event");
  if (!eventName) {
    return c.json({ error: "Missing event name" }, 400);
  }

  const deliveryId = c.req.header("x-github-delivery") || "";

  const result = await handleGitHubWebhook(
    body,
    signature,
    eventName,
    deliveryId,
  );

  if (!result.success) {
    return c.json({ error: result.error }, 400);
  }

  return c.json({ status: "success" });
}
export default githubIntegration;
