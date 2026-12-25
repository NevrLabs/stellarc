import { Hono } from "hono";
import { describeRoute, resolver, validator } from "hono-openapi";
import * as v from "valibot";
import { activitySchema, boardSchema, taskSchema } from "../schemas";
import { organizationAccess } from "../utils/organization-access-middleware";
import { isAgentApiKey } from "../utils/require-organization-permission";
import globalSearch from "./controllers/global-search";

const organizationSchema = v.object({
  id: v.string(),
  name: v.string(),
  slug: v.string(),
  logo: v.nullable(v.string()),
  metadata: v.nullable(v.string()),
  description: v.nullable(v.string()),
  createdAt: v.date(),
});

const repositorySchema = v.object({
  id: v.string(),
  organizationId: v.string(),
  provider: v.string(),
  owner: v.string(),
  name: v.string(),
  description: v.nullable(v.string()),
  url: v.string(),
  createdAt: v.date(),
});

const repoItemSchema = v.object({
  id: v.string(),
  repoId: v.string(),
  number: v.number(),
  title: v.string(),
  state: v.string(),
  url: v.string(),
  createdAt: v.date(),
});

const searchResultSchema = v.object({
  tasks: v.optional(v.array(taskSchema)),
  boards: v.optional(v.array(boardSchema)),
  organizations: v.optional(v.array(organizationSchema)),
  comments: v.optional(v.array(activitySchema)),
  activities: v.optional(v.array(activitySchema)),
  repositories: v.optional(v.array(repositorySchema)),
  issues: v.optional(v.array(repoItemSchema)),
  pullRequests: v.optional(v.array(repoItemSchema)),
});

const search = new Hono<{
  Variables: {
    userId: string;
    apiKey?: Parameters<typeof isAgentApiKey>[0];
  };
}>().get(
  "/",
  describeRoute({
    operationId: "globalSearch",
    tags: ["Search"],
    description:
      "Search across tasks, boards, organizations, comments, activities, repositories, GitHub issues, and pull requests",
    responses: {
      200: {
        description: "Search results",
        content: {
          "application/json": { schema: resolver(searchResultSchema) },
        },
      },
    },
  }),
  validator(
    "query",
    v.object({
      q: v.pipe(
        v.string(),
        v.minLength(1, "Query must be at least 1 character"),
      ),
      type: v.optional(
        v.picklist([
          "all",
          "tasks",
          "boards",
          "organizations",
          "comments",
          "activities",
          "repositories",
          "issues",
          "pullRequests",
        ]),
        "all",
      ),
      organizationId: v.optional(v.string()),
      boardId: v.optional(v.string()),
      limit: v.optional(
        v.pipe(
          v.string(),
          v.transform(Number),
          v.number(),
          v.integer("Limit must be an integer"),
          v.minValue(1, "Limit must be at least 1"),
          v.maxValue(50, "Limit must not exceed 50"),
        ),
        20,
      ),
      userEmail: v.optional(v.pipe(v.string(), v.email())),
    }),
  ),
  organizationAccess.fromQuery(),
  async (c) => {
    const { q, type, organizationId, boardId, limit, userEmail } =
      c.req.valid("query");
    const userId = c.get("userId");

    const results = await globalSearch({
      query: q,
      userId,
      userEmail,
      type,
      organizationId,
      onlyOrganizationId: isAgentApiKey(c.get("apiKey"))
        ? organizationId
        : undefined,
      boardId,
      limit,
    });

    return c.json(results);
  },
);

export default search;
