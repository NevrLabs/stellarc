/**
 * Board + Column handlers, Effect-native. Wire-compatible with Kaneo's
 * `/api/board/*` and `/api/column/*` (contract in ./groups).
 */

import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { SqlClient } from "effect/sql/SqlClient";
import { KaneoApi } from "./api";
import {
	Access,
	BadRequest,
	Conflict,
	CurrentUser,
	NotFound,
	privilegeAllows,
	sqlDie,
} from "./kernel";
import {
	BOARD,
	type BoardRow,
	COLUMN,
	type ColumnRow,
	now,
	TASK,
	type TaskRow,
} from "./rows";
import { isClosedStatus, VIRTUAL_STATUSES } from "./status";

export const DEFAULT_COLUMNS = [
	{ name: "To Do", slug: "to-do", position: 0, isFinal: false },
	{ name: "In Progress", slug: "in-progress", position: 1, isFinal: false },
	{ name: "In Review", slug: "in-review", position: 2, isFinal: false },
	{ name: "Done", slug: "done", position: 3, isFinal: true },
] as const;

export const toSlug = (name: string) => {
	const slug = name
		.normalize("NFKC")
		.toLowerCase()
		.trim()
		.replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
		.replace(/^-+|-+$/g, "");
	return /[\p{L}\p{N}]/u.test(slug) ? slug : "";
};

/** Same statistics Kaneo's getBoards computes (#226 rules). */
type TaskLike = {
	archivedAt: Date | null;
	status: string;
	dueDate: Date | null;
	startDate: Date | null;
};
export const boardStatistics = (tasks: readonly TaskLike[]) => {
	const active = tasks.filter((t) => t.archivedAt == null);
	const totalTasks = active.length;
	const completed = active.filter((t) => isClosedStatus(t.status)).length;
	const completionPercentage =
		totalTasks > 0 ? Math.round((completed / totalTasks) * 100) : 0;
	let dueDate: Date | null = null;
	for (const t of active)
		if (!dueDate || (t.dueDate && t.dueDate < dueDate)) dueDate = t.dueDate;
	let startsAt: Date | null = null;
	let endsAt: Date | null = null;
	for (const t of active) {
		const s = t.startDate ?? t.dueDate;
		const e = t.dueDate ?? t.startDate;
		if (s && (!startsAt || s < startsAt)) startsAt = s;
		if (e && (!endsAt || e > endsAt)) endsAt = e;
	}
	return { completionPercentage, totalTasks, dueDate, startsAt, endsAt };
};

export const BoardsLive = HttpApiBuilder.group(KaneoApi, "boards", (h) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient;
		const access = yield* Access;
		// Constants of ./rows: nothing of a request is in them.
		const board = sql.literal(BOARD);
		const task = sql.literal(TASK);

		const findBoard = (id: string, organizationId: string) =>
			sql<BoardRow>`SELECT ${board} FROM board
				WHERE id = ${id} AND organization_id = ${organizationId}
				LIMIT 1`;

		/** The boards, each with all of its tasks. */
		const withTasks = (boards: ReadonlyArray<BoardRow>) =>
			Effect.gen(function* () {
				if (!boards.length) return [];
				const tasks = yield* sql<TaskRow>`SELECT ${task} FROM task
					WHERE board_id = ANY(${boards.map((b) => b.id)})`;
				const byBoard = new Map<string, TaskRow[]>(
					boards.map((b) => [b.id, []]),
				);
				for (const t of tasks) byBoard.get(t.boardId)?.push(t);
				return boards.map((b) => ({ ...b, tasks: byBoard.get(b.id) ?? [] }));
			});

		const setArchivedAt = (id: string, at: Date | null) =>
			sql<BoardRow>`UPDATE board SET archived_at = ${PgTypes.timestamp(at)}
				WHERE id = ${id} RETURNING ${board}`.pipe(Effect.map(([b]) => b));

		/** A board's default assignee is a member or a team of its organization. */
		const requireOfOrganization = Effect.fn("Boards.requireOfOrganization")(
			function* (
				organizationId: string,
				userId: string | null | undefined,
				teamId: string | null | undefined,
			) {
				if (
					userId &&
					!(yield* sql`SELECT 1 FROM organization_member
						WHERE organization_id = ${organizationId} AND user_id = ${userId}
						LIMIT 1`).length
				)
					return yield* new BadRequest({
						message: "User does not belong to the organization",
					});
				if (
					teamId &&
					!(yield* sql`SELECT 1 FROM team
						WHERE organization_id = ${organizationId} AND id = ${teamId}
						LIMIT 1`).length
				)
					return yield* new BadRequest({
						message: "Team does not belong to the organization",
					});
			},
		);

		return h
			.handle(
				"list",
				Effect.fn("Boards.list")(function* ({ query: urlParams }) {
					const me = yield* CurrentUser;
					yield* access.requireMember(urlParams.organizationId);
					const includeArchived = urlParams.includeArchived === "true";
					const boards = yield* withTasks(
						yield* sql<BoardRow>`SELECT ${board} FROM board
							WHERE organization_id = ${urlParams.organizationId}
								${includeArchived ? sql`` : sql`AND archived_at IS NULL`}
							ORDER BY (archived_at IS NOT NULL), created_at`,
					);
					const visible = yield* Effect.filter(
						boards,
						(b) =>
							access
								.boardPrivilege(urlParams.organizationId, b.id)
								.pipe(Effect.map((p) => privilegeAllows(p, "view"))),
						{ concurrency: 8 },
					);
					let scoped = visible;
					if (urlParams.teamId) {
						const ids = visible.map((b) => b.id);
						const grants = ids.length
							? yield* sql<{
									resourceId: string;
									teamId: string | null;
									privilege: string;
								}>`SELECT resource_id AS "resourceId", team_id AS "teamId",
										privilege
									FROM resource_grant
									WHERE organization_id = ${urlParams.organizationId}
										AND resource_type = 'board'`
							: [];
						const granted = new Set(grants.map((g) => g.resourceId));
						scoped = visible.filter(
							(b) =>
								!granted.has(b.id) ||
								grants.some(
									(g) =>
										g.resourceId === b.id &&
										g.teamId === urlParams.teamId &&
										privilegeAllows(g.privilege as never, "view"),
								),
						);
					}
					void me;
					return scoped.map((board) => ({
						...board,
						statistics: boardStatistics(board.tasks),
						archivedTasks: [],
						plannedTasks: [],
						triageTasks: [],
						columns: [],
					}));
				}, sqlDie),
			)
			.handle(
				"create",
				Effect.fn("Boards.create")(function* ({ payload }) {
					yield* access.requireMember(payload.organizationId);
					yield* access.requirePermission(payload.organizationId, {
						board: ["create"],
					});
					return yield* sql.withTransaction(
						Effect.gen(function* () {
							const [created] = yield* sql<BoardRow>`
								INSERT INTO board (id, organization_id, name, icon, slug)
								VALUES (${createId()}, ${payload.organizationId},
									${payload.name}, ${payload.icon}, ${payload.slug})
								RETURNING ${board}`;
							for (const col of DEFAULT_COLUMNS)
								yield* sql`INSERT INTO "column"
									(id, board_id, name, slug, position, is_final)
									VALUES (${createId()}, ${created.id}, ${col.name},
										${col.slug}, ${col.position}, ${col.isFinal})`;
							return created;
						}),
					);
				}, sqlDie),
			)
			.handle(
				"get",
				Effect.fn("Boards.get")(function* ({ params: path }) {
					const organizationId = yield* access.guardBoard(path.id, "view");
					const [found] = yield* withTasks(
						yield* findBoard(path.id, organizationId),
					);
					if (!found)
						return yield* new NotFound({ message: "Board not found" });
					return found;
				}, sqlDie),
			)
			.handle(
				"update",
				Effect.fn("Boards.update")(function* ({ params: path, payload }) {
					const organizationId = yield* access.guardBoard(path.id, "edit");
					yield* access.requirePermission(organizationId, {
						board: ["update"],
					});
					if (!(yield* findBoard(path.id, organizationId)).length)
						return yield* new NotFound({
							message:
								"Board doesn't exist or doesn't belong to the specified organization",
						});
					yield* requireOfOrganization(
						organizationId,
						payload.defaultAssigneeId,
						payload.defaultAssigneeTeamId,
					);
					const [updated] = yield* sql<BoardRow>`UPDATE board SET ${sql.update({
						name: payload.name,
						icon: payload.icon,
						slug: payload.slug,
						description: payload.description,
						is_public: payload.isPublic,
						...(payload.subtaskDepthLimit === undefined
							? {}
							: { subtask_depth_limit: payload.subtaskDepthLimit }),
						...(payload.taskStatusOrder === undefined
							? {}
							: { task_status_order: PgTypes.jsonb(payload.taskStatusOrder) }),
						...(payload.backlogStatusOrder === undefined
							? {}
							: {
									backlog_status_order: PgTypes.jsonb(
										payload.backlogStatusOrder,
									),
								}),
						...(payload.defaultAssigneeId === undefined
							? {}
							: { default_assignee_id: payload.defaultAssigneeId }),
						...(payload.defaultAssigneeTeamId === undefined
							? {}
							: { default_assignee_team_id: payload.defaultAssigneeTeamId }),
					})} WHERE id = ${path.id} RETURNING ${board}`;
					return updated;
				}, sqlDie),
			)
			.handle(
				"delete",
				Effect.fn("Boards.delete")(function* ({ params: path }) {
					const organizationId = yield* access.guardBoard(path.id, "edit");
					yield* access.requirePermission(organizationId, {
						board: ["delete"],
					});
					const [existing] = yield* withTasks(
						yield* findBoard(path.id, organizationId),
					);
					if (!existing)
						return yield* new NotFound({ message: "Board not found" });
					yield* sql`DELETE FROM board WHERE id = ${path.id}`;
					return existing;
				}, sqlDie),
			)
			.handle(
				"archive",
				Effect.fn("Boards.archive")(function* ({ params: path }) {
					const organizationId = yield* access.guardBoard(path.id, "edit");
					yield* access.requirePermission(organizationId, {
						board: ["update"],
					});
					if (!(yield* findBoard(path.id, organizationId)).length)
						return yield* new NotFound({
							message:
								"Board doesn't exist or doesn't belong to the specified organization",
						});
					return yield* setArchivedAt(path.id, new Date());
				}, sqlDie),
			)
			.handle(
				"unarchive",
				Effect.fn("Boards.unarchive")(function* ({ params: path }) {
					const organizationId = yield* access.guardBoard(path.id, "edit");
					yield* access.requirePermission(organizationId, {
						board: ["update"],
					});
					if (!(yield* findBoard(path.id, organizationId)).length)
						return yield* new NotFound({
							message:
								"Board doesn't exist or doesn't belong to the specified organization",
						});
					return yield* setArchivedAt(path.id, null);
				}, sqlDie),
			);
	}),
);

export const ColumnsLive = HttpApiBuilder.group(KaneoApi, "columns", (h) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient;
		const access = yield* Access;
		// A constant of ./rows: nothing of a request is in it.
		const column = sql.literal(COLUMN);

		const guardColumn = (id: string, required: "view" | "edit") =>
			Effect.gen(function* () {
				const [col] = yield* sql<{ boardId: string }>`
					SELECT board_id AS "boardId" FROM "column"
					WHERE id = ${id} LIMIT 1`;
				if (!col)
					return yield* new BadRequest({
						message: "Organization ID could not be determined",
					});
				return yield* access.guardBoard(col.boardId, required);
			});

		const listColumns = (boardId: string) =>
			sql<ColumnRow>`SELECT ${column} FROM "column"
				WHERE board_id = ${boardId} ORDER BY position`;

		const findColumn = (id: string) =>
			sql<ColumnRow>`SELECT ${column} FROM "column" WHERE id = ${id}`.pipe(
				Effect.map(([c]) => c),
			);

		return h
			.handle(
				"list",
				Effect.fn("Columns.list")(function* ({ params: path }) {
					yield* access.guardBoard(path.boardId, "view");
					return yield* listColumns(path.boardId);
				}, sqlDie),
			)
			.handle(
				"create",
				Effect.fn("Columns.create")(function* ({ params: path, payload }) {
					const organizationId = yield* access.guardBoard(path.boardId, "edit");
					yield* access.requirePermission(organizationId, {
						board: ["update"],
					});
					const slug = toSlug(payload.name);
					if (!slug)
						return yield* new BadRequest({
							message:
								"Column name must contain at least one alphanumeric character",
						});
					if ((VIRTUAL_STATUSES as readonly string[]).includes(slug))
						return yield* new Conflict({
							message: `Column slug "${slug}" is reserved for virtual task statuses`,
						});
					const existing = yield* sql`SELECT 1 FROM "column"
						WHERE board_id = ${path.boardId} AND slug = ${slug}`;
					if (existing.length)
						return yield* new Conflict({
							message: `Column with slug "${slug}" already exists in this board`,
						});
					const [max] = yield* sql<{ position: number }>`
						SELECT COALESCE(MAX(position), -1) AS position FROM "column"
						WHERE board_id = ${path.boardId}`;
					const [created] = yield* sql<ColumnRow>`INSERT INTO "column"
						(id, board_id, name, slug, position, icon, color, is_final)
						VALUES (${createId()}, ${path.boardId}, ${payload.name}, ${slug},
							${max.position + 1}, ${payload.icon || null},
							${payload.color || null}, ${payload.isFinal ?? false})
						RETURNING ${column}`;
					return created;
				}, sqlDie),
			)
			.handle(
				"reorder",
				Effect.fn("Columns.reorder")(function* ({ params: path, payload }) {
					const organizationId = yield* access.guardBoard(path.boardId, "edit");
					yield* access.requirePermission(organizationId, {
						board: ["update"],
					});
					return yield* sql.withTransaction(
						Effect.gen(function* () {
							for (const col of payload.columns) {
								const [u] = yield* sql`UPDATE "column"
									SET position = ${col.position}, updated_at = ${now()}
									WHERE id = ${col.id} AND board_id = ${path.boardId}
									RETURNING id`;
								if (!u)
									return yield* new BadRequest({
										message: `Column ${col.id} does not belong to this board`,
									});
							}
							return yield* listColumns(path.boardId);
						}),
					);
				}, sqlDie),
			)
			.handle(
				"update",
				Effect.fn("Columns.update")(function* ({ params: path, payload }) {
					const organizationId = yield* guardColumn(path.id, "edit");
					yield* access.requirePermission(organizationId, {
						board: ["update"],
					});
					const existing = yield* findColumn(path.id);
					if (!existing)
						return yield* new NotFound({ message: "Column not found" });
					const changes = {
						...(payload.name !== undefined && { name: payload.name }),
						...(payload.icon !== undefined && { icon: payload.icon }),
						...(payload.color !== undefined && { color: payload.color }),
						...(payload.isFinal !== undefined && {
							is_final: payload.isFinal,
						}),
					};
					// Kaneo answers 500 here, and so does its legacy route.
					if (!Object.keys(changes).length)
						return yield* Effect.die(new Error("No values to set"));
					const [updated] = yield* sql<ColumnRow>`UPDATE "column"
						SET ${sql.update({ ...changes, updated_at: now() })}
						WHERE id = ${path.id} RETURNING ${column}`;
					return updated;
				}, sqlDie),
			)
			.handle(
				"delete",
				Effect.fn("Columns.delete")(function* ({ params: path }) {
					const organizationId = yield* guardColumn(path.id, "edit");
					yield* access.requirePermission(organizationId, {
						board: ["update"],
					});
					const existing = yield* findColumn(path.id);
					if (!existing)
						return yield* new NotFound({ message: "Column not found" });
					const used = yield* sql`SELECT 1 FROM task
						WHERE column_id = ${path.id} LIMIT 1`;
					if (used.length)
						return yield* new Conflict({
							message:
								"Cannot delete column that contains tasks. Move or delete tasks first.",
						});
					yield* sql`DELETE FROM "column" WHERE id = ${path.id}`;
					return existing;
				}, sqlDie),
			);
	}),
);
