/**
 * Label domain, Effect-native. Wire-compatible with Kaneo `/api/label/*`.
 * Side effects (WS/notification events, GitHub/Gitea label sync) go through
 * the DomainEvents port so not-yet-migrated consumers keep working.
 */

import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { SqlClient } from "effect/sql/SqlClient";
import { KaneoApi } from "./api";
import {
	Access,
	BadRequest,
	CurrentUser,
	DomainEvents,
	detach,
	NotFound,
	privilegeAllows,
	sqlDie,
} from "./kernel";
import { LABEL, type LabelRow, now } from "./rows";

export const LabelsLive = HttpApiBuilder.group(KaneoApi, "labels", (h) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient;
		const access = yield* Access;
		const ports = yield* DomainEvents;
		// A constant of ./rows: nothing of a request is in it.
		const columns = sql.literal(LABEL);

		const labelOrg = (id: string) =>
			sql<{ organizationId: string | null }>`
				SELECT organization_id AS "organizationId" FROM label
				WHERE id = ${id} LIMIT 1`.pipe(
				Effect.map(([l]) => l?.organizationId ?? null),
			);

		const findLabel = (id: string) =>
			sql<LabelRow>`SELECT ${columns} FROM label
				WHERE id = ${id} LIMIT 1`.pipe(Effect.map(([l]) => l));

		const setTask = (id: string, taskId: string | null) =>
			sql<LabelRow>`UPDATE label SET task_id = ${taskId}, updated_at = ${now()}
				WHERE id = ${id} RETURNING ${columns}`;

		const remove = (id: string) =>
			sql<LabelRow>`DELETE FROM label WHERE id = ${id} RETURNING ${columns}`;

		const taskWithOrg = (taskId: string) =>
			sql<{ id: string; boardId: string; organizationId: string }>`
				SELECT task.id, task.board_id AS "boardId",
					board.organization_id AS "organizationId"
				FROM task JOIN board ON task.board_id = board.id
				WHERE task.id = ${taskId} LIMIT 1`.pipe(Effect.map(([t]) => t));

		/** The task of a label, for who may do this with its board. */
		const taskFor = Effect.fn("Labels.taskFor")(function* (
			taskId: string,
			required: "view" | "edit",
		) {
			const task = yield* taskWithOrg(taskId);
			if (
				!task ||
				!privilegeAllows(
					yield* access.boardPrivilege(task.organizationId, task.boardId),
					required,
				)
			)
				return yield* new NotFound({ message: "Task not found" });
			return task;
		});
		/** The task whose label changes. */
		const editableTask = (taskId: string) => taskFor(taskId, "edit");

		/** Those of an organization's labels that are its own, or on a task whose
		 * board the caller may see, or edit. */
		const labelsOnBoards = Effect.fn("Labels.labelsOnBoards")(function* (
			organizationId: string,
			required: "view" | "edit",
			name?: string,
		) {
			const labels = yield* sql<LabelRow & { boardId: string | null }>`
				SELECT ${columns},
					(SELECT board_id FROM task WHERE id = label.task_id) AS "boardId"
				FROM label
				WHERE label.organization_id = ${organizationId}
					${name === undefined ? sql`` : sql`AND label.name = ${name}`}`;
			const on = yield* access.boardPrivileges(organizationId, [
				...new Set(labels.flatMap((l) => l.boardId ?? [])),
			]);
			return labels.filter(
				(l) => l.boardId === null || privilegeAllows(on(l.boardId), required),
			);
		});

		const emit = (event: string, data: unknown) =>
			Effect.promise(() => ports.publish(event, data)).pipe(
				Effect.withSpan("Kaneo.publish", { attributes: { event } }),
			);
		const sync = (taskId: string, name: string, color: string) =>
			detach("label sync", () => ports.labelSync.upsert(taskId, name, color));
		const unsync = (taskId: string, name: string, alsoGitea: boolean) =>
			detach("label unsync", () =>
				ports.labelSync.remove(taskId, name, alsoGitea),
			);

		return h
			.handle(
				"byTask",
				Effect.fn("Labels.byTask")(function* ({ params: path }) {
					yield* access.guardTask(path.taskId, "view");
					return yield* sql<LabelRow>`SELECT ${columns} FROM label
						WHERE task_id = ${path.taskId}`;
				}, sqlDie),
			)
			.handle(
				"byOrganization",
				Effect.fn("Labels.byOrganization")(function* ({ params: path }) {
					yield* access.guardOrg(path.organizationId);
					const labels = yield* labelsOnBoards(path.organizationId, "view");
					return labels.map(({ boardId: _, ...label }) => label);
				}, sqlDie),
			)
			.handle(
				"create",
				Effect.fn("Labels.create")(function* ({ payload }) {
					const me = yield* CurrentUser;
					const organizationId = yield* access.guardOrg(payload.organizationId);
					yield* access.requirePermission(organizationId, {
						label: ["create"],
					});
					const { name, color, taskId } = payload;
					if (taskId) {
						const task = yield* editableTask(taskId);
						if (task.organizationId !== organizationId)
							return yield* new NotFound({ message: "Task not found" });
						const [inserted] = yield* sql<LabelRow>`INSERT INTO label
							(id, name, color, task_id, organization_id)
							VALUES (${createId()}, ${name}, ${color}, ${taskId},
								${task.organizationId})
							ON CONFLICT (task_id, name) DO NOTHING
							RETURNING ${columns}`;
						const label =
							inserted ??
							(yield* sql<LabelRow>`SELECT ${columns} FROM label
								WHERE task_id = ${taskId} AND name = ${name} LIMIT 1`)[0];
						if (!label)
							return yield* Effect.die(
								new Error("Failed to create or resolve label"),
							);
						if (inserted) {
							yield* sync(taskId, name, color);
							yield* emit("task.label_created", {
								boardId: task.boardId,
								taskId: task.id,
								userId: me.userId,
								type: "label_created",
							});
						}
						return label;
					}
					const [inserted] = yield* sql<LabelRow>`INSERT INTO label
						(id, name, color, organization_id)
						VALUES (${createId()}, ${name}, ${color}, ${organizationId})
						ON CONFLICT (organization_id, name) WHERE task_id IS NULL
							DO NOTHING
						RETURNING ${columns}`;
					const label =
						inserted ??
						(yield* sql<LabelRow>`SELECT ${columns} FROM label
							WHERE organization_id = ${organizationId} AND name = ${name}
								AND task_id IS NULL LIMIT 1`)[0];
					if (!label)
						return yield* Effect.die(
							new Error("Failed to create or resolve label"),
						);
					return label;
				}, sqlDie),
			)
			.handle(
				"get",
				Effect.fn("Labels.get")(function* ({ params: path }) {
					yield* access.guardOrg(yield* labelOrg(path.id));
					// Kaneo returns the row or null (findFirst), never 404, here.
					const label = yield* findLabel(path.id);
					if (label?.taskId) yield* taskFor(label.taskId, "view");
					return label ?? null;
				}, sqlDie),
			)
			.handle(
				"assign",
				Effect.fn("Labels.assign")(function* ({ params: path, payload }) {
					const me = yield* CurrentUser;
					const organizationId = yield* access.guardOrg(
						yield* labelOrg(path.id),
					);
					yield* access.requirePermission(organizationId, {
						label: ["update"],
					});
					const label = yield* findLabel(path.id);
					if (!label)
						return yield* new NotFound({ message: "Label not found" });
					const task = yield* taskWithOrg(payload.taskId);
					if (!task) return yield* new NotFound({ message: "Task not found" });
					if (
						label.organizationId &&
						label.organizationId !== task.organizationId
					)
						return yield* new BadRequest({
							message: "Label and task must belong to the same organization",
						});
					yield* editableTask(payload.taskId);
					if (label.taskId && label.taskId !== payload.taskId)
						yield* editableTask(label.taskId);
					const [updated] = yield* setTask(path.id, payload.taskId);
					yield* sync(payload.taskId, updated.name, updated.color);
					yield* emit("task.label_assigned", {
						label: updated,
						task,
						boardId: task.boardId,
						taskId: task.id,
						userId: me.userId,
						type: "label_assigned",
					});
					return updated;
				}, sqlDie),
			)
			.handle(
				"unassign",
				Effect.fn("Labels.unassign")(function* ({ params: path }) {
					const me = yield* CurrentUser;
					const organizationId = yield* access.guardOrg(
						yield* labelOrg(path.id),
					);
					yield* access.requirePermission(organizationId, {
						label: ["update"],
					});
					const label = yield* findLabel(path.id);
					if (!label)
						return yield* new NotFound({ message: "Label not found" });
					if (!label.taskId)
						return yield* new BadRequest({
							message: "Label is not assigned to a task",
						});
					const task = yield* editableTask(label.taskId);
					const [updated] = yield* setTask(path.id, null);
					yield* unsync(label.taskId, label.name, false);
					yield* emit("task.label_unassigned", {
						label: updated,
						task,
						boardId: task.boardId,
						taskId: label.taskId,
						userId: me.userId,
						type: "label_unassigned",
					});
					return updated;
				}, sqlDie),
			)
			.handle(
				"update",
				Effect.fn("Labels.update")(function* ({ params: path, payload }) {
					const organizationId = yield* access.guardOrg(
						yield* labelOrg(path.id),
					);
					yield* access.requirePermission(organizationId, {
						label: ["update"],
					});
					return yield* sql.withTransaction(
						Effect.gen(function* () {
							const label = yield* findLabel(path.id);
							if (!label)
								return yield* new NotFound({ message: "Label not found" });
							if (label.taskId) yield* editableTask(label.taskId);
							// An organization's label takes its copies along, on the
							// tasks whose board the caller may edit.
							const copies =
								!label.taskId && label.organizationId
									? (yield* labelsOnBoards(
											label.organizationId,
											"edit",
											label.name,
										)).flatMap((l) => (l.taskId ? [l.id] : []))
									: [];
							const [updated] = yield* sql<LabelRow>`UPDATE label
								SET name = ${payload.name}, color = ${payload.color},
									updated_at = ${now()}
								WHERE id = ${path.id} RETURNING ${columns}`;
							if (copies.length)
								yield* sql`UPDATE label
									SET name = ${payload.name}, color = ${payload.color},
										updated_at = ${now()}
									WHERE id = ANY(${copies}) AND task_id IS NOT NULL`;
							return updated;
						}),
					);
				}, sqlDie),
			)
			.handle(
				"delete",
				Effect.fn("Labels.delete")(function* ({ params: path }) {
					const me = yield* CurrentUser;
					const organizationId = yield* access.guardOrg(
						yield* labelOrg(path.id),
					);
					yield* access.requirePermission(organizationId, {
						label: ["delete"],
					});
					const label = yield* findLabel(path.id);
					if (!label)
						return yield* new NotFound({ message: "Label not found" });
					if (label.taskId) {
						const task = yield* editableTask(label.taskId);
						const [deleted] = yield* remove(path.id);
						if (!deleted)
							return yield* new NotFound({ message: "Label not found" });
						if (deleted.taskId)
							yield* unsync(deleted.taskId, deleted.name, false);
						yield* emit("task.label_deleted", {
							label: deleted,
							task,
							boardId: task.boardId,
							taskId: task.id,
							userId: me.userId,
							type: "label_deleted",
						});
						return deleted;
					}
					const affected = label.organizationId
						? (yield* labelsOnBoards(
								label.organizationId,
								"edit",
								label.name,
							)).filter((l) => l.taskId)
						: [];
					const [deleted] = yield* sql.withTransaction(
						Effect.tap(
							remove(path.id),
							() => sql`DELETE FROM label
								WHERE id = ANY(${affected.map((l) => l.id)})
									AND task_id IS NOT NULL`,
						),
					);
					if (!deleted)
						return yield* new NotFound({ message: "Label not found" });
					for (const { boardId, ...l } of affected) {
						const taskId = l.taskId as string;
						yield* unsync(taskId, l.name, true);
						yield* emit("task.label_deleted", {
							label: l,
							task: { id: taskId, boardId },
							boardId,
							taskId,
							userId: me.userId,
							type: "label_deleted",
						});
					}
					return deleted;
				}, sqlDie),
			);
	}),
);
