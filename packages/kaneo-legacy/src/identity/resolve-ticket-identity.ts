import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";
import {
  normalizeBoardKey,
  normalizeOrganizationSlug,
  parseTicketKey,
} from "./identity";

export type ResolvedTicketIdentity = {
  ticketId: string;
  ticketKey: string;
  number: number;
  title: string;
  organization: { id: string; slug: string };
  board: { id: string; key: string };
  resolution: {
    usedOrganizationAlias: boolean;
    usedBoardAlias: boolean;
    usedLegacyId: boolean;
  };
};

type OrganizationIdentity = { id: string; slug: string; alias: boolean };
type BoardIdentity = { id: string; slug: string; alias: boolean };
type TicketIdentity = {
  id: string;
  title: string;
  number: number;
  boardId: string;
};

export type TicketIdentityRepository = {
  findOrganization(identifier: string): Promise<OrganizationIdentity | null>;
  findBoard(organizationId: string, key: string): Promise<BoardIdentity | null>;
  findTicketByNumber(
    boardId: string,
    number: number,
  ): Promise<TicketIdentity | null>;
  findTicketById(
    organizationId: string,
    ticketId: string,
  ): Promise<(TicketIdentity & { boardSlug: string }) | null>;
};

export async function resolveTicketIdentity(
  organizationIdentifier: string,
  ticketIdentifier: string,
  repository: TicketIdentityRepository = databaseTicketIdentityRepository,
): Promise<ResolvedTicketIdentity | null> {
  const organization = await repository.findOrganization(
    organizationIdentifier,
  );
  if (!organization) return null;

  const parsed = parseTicketKey(ticketIdentifier);
  if (parsed) {
    const board = await repository.findBoard(
      organization.id,
      normalizeBoardKey(parsed.boardKey),
    );
    if (!board) return null;
    const ticket = await repository.findTicketByNumber(board.id, parsed.number);
    if (!ticket) return null;
    return {
      ticketId: ticket.id,
      ticketKey: `${normalizeBoardKey(board.slug)}-${ticket.number}`,
      number: ticket.number,
      title: ticket.title,
      organization: { id: organization.id, slug: organization.slug },
      board: { id: board.id, key: normalizeBoardKey(board.slug) },
      resolution: {
        usedOrganizationAlias: organization.alias,
        usedBoardAlias: board.alias,
        usedLegacyId: false,
      },
    };
  }

  const ticket = await repository.findTicketById(
    organization.id,
    ticketIdentifier,
  );
  if (!ticket) return null;
  return {
    ticketId: ticket.id,
    ticketKey: `${normalizeBoardKey(ticket.boardSlug)}-${ticket.number}`,
    number: ticket.number,
    title: ticket.title,
    organization: { id: organization.id, slug: organization.slug },
    board: { id: ticket.boardId, key: normalizeBoardKey(ticket.boardSlug) },
    resolution: {
      usedOrganizationAlias: organization.alias,
      usedBoardAlias: false,
      usedLegacyId: true,
    },
  };
}

type Slugged = { id: string; slug: string };

export const databaseTicketIdentityRepository: TicketIdentityRepository = {
  async findOrganization(identifier) {
    const normalized = normalizeOrganizationSlug(identifier);
    const [current] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<Slugged>`SELECT id, slug FROM organization
          WHERE lower(slug) = ${normalized} OR id = ${identifier} LIMIT 1`,
      ),
    );
    if (current) return { ...current, alias: false };
    const [alias] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<Slugged>`SELECT organization.id, organization.slug
          FROM organization_slug_alias alias
            JOIN organization ON alias.organization_id = organization.id
          WHERE lower(alias.slug) = ${normalized} LIMIT 1`,
      ),
    );
    return alias ? { ...alias, alias: true } : null;
  },
  async findBoard(organizationId, key) {
    const normalized = key.toLowerCase();
    const [current] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<Slugged>`SELECT id, slug FROM board
          WHERE organization_id = ${organizationId}
            AND lower(slug) = ${normalized} LIMIT 1`,
      ),
    );
    if (current) return { ...current, alias: false };
    const [alias] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<Slugged>`SELECT board.id, board.slug
          FROM board_key_alias alias JOIN board ON alias.board_id = board.id
          WHERE alias.organization_id = ${organizationId}
            AND lower(alias.key) = ${normalized} LIMIT 1`,
      ),
    );
    return alias ? { ...alias, alias: true } : null;
  },
  async findTicketByNumber(boardId, number) {
    // `int4`: a number past the column's range is still an error, not a miss.
    const [ticket] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<TicketIdentity>`
          SELECT id, title, number, board_id AS "boardId" FROM task
          WHERE board_id = ${boardId} AND number = ${PgTypes.int4(number)}
            AND deleted_at IS NULL LIMIT 1`,
      ),
    );
    return ticket ?? null;
  },
  async findTicketById(organizationId, ticketId) {
    const [ticket] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<
          Omit<TicketIdentity, "number"> & {
            number: number | null;
            boardSlug: string;
          }
        >`SELECT task.id, task.title, task.number, task.board_id AS "boardId",
            board.slug AS "boardSlug"
          FROM task JOIN board ON task.board_id = board.id
          WHERE task.id = ${ticketId}
            AND board.organization_id = ${organizationId}
            AND task.deleted_at IS NULL LIMIT 1`,
      ),
    );
    return ticket?.number == null
      ? null
      : (ticket as TicketIdentity & { boardSlug: string });
  },
};
