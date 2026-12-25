import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";
import { onVisibleBoards } from "../task/board-access";

export type IdentityAliasInventory = {
  organization: { currentSlug: string; aliases: string[] };
  boards: Array<{
    boardId: string;
    boardName: string;
    currentKey: string;
    aliases: string[];
  }>;
};

export type IdentityAliasRepository = {
  findOrganization(id: string): Promise<{ id: string; slug: string } | null>;
  listOrganizationAliases(id: string): Promise<string[]>;
  listBoards(
    id: string,
  ): Promise<Array<{ id: string; name: string; key: string }>>;
  listBoardAliases(
    id: string,
  ): Promise<Array<{ boardId: string; key: string }>>;
};

/** The boards are those that the user may see. */
export async function listIdentityAliases(
  organizationId: string,
  userId: string,
  repository: IdentityAliasRepository = databaseIdentityAliasRepository,
): Promise<IdentityAliasInventory | null> {
  const organization = await repository.findOrganization(organizationId);
  if (!organization) return null;

  const [aliases, boards, boardAliases] = await Promise.all([
    repository.listOrganizationAliases(organization.id),
    repository.listBoards(organization.id),
    repository.listBoardAliases(organization.id),
  ]);

  const visible = await onVisibleBoards(
    userId,
    organization.id,
    boards.map((board) => ({ ...board, boardId: board.id })),
  );

  return {
    organization: {
      currentSlug: organization.slug,
      aliases: aliases.sort((a, b) => a.localeCompare(b)),
    },
    boards: visible
      .map((board) => ({
        boardId: board.id,
        boardName: board.name,
        currentKey: board.key,
        aliases: boardAliases
          .filter((alias) => alias.boardId === board.id)
          .map((alias) => alias.key)
          .sort((a, b) => a.localeCompare(b)),
      }))
      .sort((a, b) => a.boardName.localeCompare(b.boardName)),
  };
}

export const databaseIdentityAliasRepository: IdentityAliasRepository = {
  async findOrganization(id) {
    const [organization] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{ id: string; slug: string }>`
          SELECT id, slug FROM organization WHERE id = ${id} LIMIT 1`,
      ),
    );
    return organization ?? null;
  },
  async listOrganizationAliases(id) {
    const rows = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{ slug: string }>`SELECT slug FROM organization_slug_alias
          WHERE organization_id = ${id} ORDER BY slug`,
      ),
    );
    return rows.map((row) => row.slug);
  },
  async listBoards(id) {
    const rows = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{ id: string; name: string; key: string }>`
          SELECT id, name, slug AS key FROM board
          WHERE organization_id = ${id} ORDER BY name`,
      ),
    );
    return [...rows];
  },
  async listBoardAliases(id) {
    const rows = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{ boardId: string; key: string }>`
          SELECT board_id AS "boardId", key FROM board_key_alias
          WHERE organization_id = ${id} ORDER BY key`,
      ),
    );
    return [...rows];
  },
};
