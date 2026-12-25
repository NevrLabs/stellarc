import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { now } from "../../../kaneo/src/rows";
import { runSql } from "../database/effect-sql";
import {
  normalizeBoardKey,
  normalizeOrganizationSlug,
  normalizeProjectSlug,
} from "./identity";

const ORGANIZATION_SLUG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const BOARD_KEY = /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*$/;
const PROJECT_SLUG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export async function renameOrganizationSlug(
  organizationId: string,
  requestedSlug: string,
) {
  const slug = normalizeOrganizationSlug(requestedSlug);
  if (slug.length < 2 || slug.length > 63 || !ORGANIZATION_SLUG.test(slug)) {
    throw new HTTPException(400, { message: "Invalid organization slug" });
  }
  return runSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const [organization] = yield* sql<{ id: string; slug: string }>`
            SELECT id, slug FROM organization WHERE id = ${organizationId}
            LIMIT 1 FOR UPDATE`;
          if (!organization)
            return yield* Effect.fail(
              new HTTPException(404, { message: "Organization not found" }),
            );
          if (normalizeOrganizationSlug(organization.slug) === slug)
            return organization;

          const [currentOwner] = yield* sql`SELECT id FROM organization
            WHERE lower(slug) = ${slug} AND id <> ${organizationId} LIMIT 1`;
          const [aliasOwner] = yield* sql<{ organizationId: string }>`
            SELECT organization_id AS "organizationId"
            FROM organization_slug_alias WHERE lower(slug) = ${slug} LIMIT 1`;
          if (
            currentOwner ||
            (aliasOwner && aliasOwner.organizationId !== organizationId)
          )
            return yield* Effect.fail(
              new HTTPException(409, {
                message: "Organization slug is already reserved",
              }),
            );

          yield* sql`INSERT INTO organization_slug_alias
            (id, organization_id, slug)
            VALUES (${createId()}, ${organizationId}, ${organization.slug})
            ON CONFLICT DO NOTHING`;
          yield* sql`DELETE FROM organization_slug_alias
            WHERE organization_id = ${organizationId} AND lower(slug) = ${slug}`;
          const [updated] = yield* sql<{ id: string; slug: string }>`
            UPDATE organization SET slug = ${slug}
            WHERE id = ${organizationId} RETURNING id, slug`;
          return updated;
        }),
      );
    }),
  );
}

export async function renameBoardKey(
  boardId: string,
  organizationId: string,
  requestedKey: string,
) {
  const key = normalizeBoardKey(requestedKey);
  if (key.length < 2 || key.length > 20 || !BOARD_KEY.test(key)) {
    throw new HTTPException(400, { message: "Invalid board key" });
  }
  return runSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const [board] = yield* sql<{ id: string; slug: string }>`
            SELECT id, slug FROM board
            WHERE id = ${boardId} AND organization_id = ${organizationId}
            LIMIT 1 FOR UPDATE`;
          if (!board)
            return yield* Effect.fail(
              new HTTPException(404, { message: "Board not found" }),
            );
          if (normalizeBoardKey(board.slug) === key)
            return { id: board.id, key };

          const normalized = key.toLowerCase();
          const [currentOwner] = yield* sql`SELECT id FROM board
            WHERE organization_id = ${organizationId}
              AND lower(slug) = ${normalized} AND id <> ${boardId} LIMIT 1`;
          const [aliasOwner] = yield* sql<{ boardId: string }>`
            SELECT board_id AS "boardId" FROM board_key_alias
            WHERE organization_id = ${organizationId}
              AND lower(key) = ${normalized} LIMIT 1`;
          if (currentOwner || (aliasOwner && aliasOwner.boardId !== boardId))
            return yield* Effect.fail(
              new HTTPException(409, {
                message: "Board key is already reserved",
              }),
            );

          yield* sql`INSERT INTO board_key_alias
            (id, organization_id, board_id, key)
            VALUES (${createId()}, ${organizationId}, ${boardId}, ${board.slug})
            ON CONFLICT DO NOTHING`;
          yield* sql`DELETE FROM board_key_alias
            WHERE board_id = ${boardId} AND lower(key) = ${normalized}`;
          const [updated] = yield* sql<{ id: string; key: string }>`
            UPDATE board SET slug = ${key}
            WHERE id = ${boardId} RETURNING id, slug AS key`;
          return updated;
        }),
      );
    }),
  );
}

export async function renameProjectSlug(
  projectId: string,
  organizationId: string,
  requestedSlug: string,
) {
  const slug = normalizeProjectSlug(requestedSlug);
  if (slug.length < 2 || slug.length > 63 || !PROJECT_SLUG.test(slug)) {
    throw new HTTPException(400, { message: "Invalid project slug" });
  }
  return runSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const [project] = yield* sql<{ id: string; slug: string }>`
            SELECT id, slug FROM project
            WHERE id = ${projectId} AND organization_id = ${organizationId}
            LIMIT 1 FOR UPDATE`;
          if (!project)
            return yield* Effect.fail(
              new HTTPException(404, { message: "Project not found" }),
            );
          if (normalizeProjectSlug(project.slug) === slug)
            return { id: project.id, slug };

          const [currentOwner] = yield* sql`SELECT id FROM project
            WHERE organization_id = ${organizationId}
              AND lower(slug) = ${slug} AND id <> ${projectId} LIMIT 1`;
          const [aliasOwner] = yield* sql<{ projectId: string }>`
            SELECT project_id AS "projectId" FROM project_slug_alias
            WHERE organization_id = ${organizationId}
              AND lower(slug) = ${slug} LIMIT 1`;
          if (
            currentOwner ||
            (aliasOwner && aliasOwner.projectId !== projectId)
          )
            return yield* Effect.fail(
              new HTTPException(409, {
                message: "Project slug is already reserved",
              }),
            );

          yield* sql`INSERT INTO project_slug_alias
            (id, organization_id, project_id, slug)
            VALUES (${createId()}, ${organizationId}, ${projectId},
              ${project.slug})
            ON CONFLICT DO NOTHING`;
          yield* sql`DELETE FROM project_slug_alias
            WHERE project_id = ${projectId} AND lower(slug) = ${slug}`;
          const [updated] = yield* sql<{ id: string; slug: string }>`
            UPDATE project SET slug = ${slug}, updated_at = ${now()}
            WHERE id = ${projectId} RETURNING id, slug`;
          return updated;
        }),
      );
    }),
  );
}
