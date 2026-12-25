/**
 * Kaneo's rows as `/api/*` answers them.
 *
 * Each `SELECT` list names every column of its table, under the API's name and
 * in the API's key order; the parity test compares both with the legacy tree.
 * The driver returns `timestamp` as a `Date` that reads the stored fields as
 * UTC, `jsonb` parsed, and `integer` as a number: what the API needs.
 */

import { PgTypes } from "@effect/sql-pg";

/** For the `updated_at` of a changed row. A bare `Date` would bind as
 * `timestamptz`, and storing that in a `timestamp` column shifts it by the
 * session's time zone. */
export const now = () => PgTypes.timestamp(new Date());

export interface BoardRow {
	readonly id: string;
	readonly organizationId: string;
	readonly slug: string;
	readonly icon: string | null;
	readonly name: string;
	readonly description: string | null;
	readonly createdAt: Date;
	readonly isPublic: boolean | null;
	readonly archivedAt: Date | null;
	readonly lastTaskNumber: number;
	readonly orgPrivilege: string | null;
	readonly taskStatusOrder: string[];
	readonly backlogStatusOrder: string[];
	readonly subtaskDepthLimit: number;
	readonly defaultAssigneeId: string | null;
	readonly defaultAssigneeTeamId: string | null;
}
export const BOARD = `board.id, board.organization_id AS "organizationId",
	board.slug, board.icon, board.name, board.description,
	board.created_at AS "createdAt", board.is_public AS "isPublic",
	board.archived_at AS "archivedAt",
	board.last_task_number AS "lastTaskNumber",
	board.org_privilege AS "orgPrivilege",
	board.task_status_order AS "taskStatusOrder",
	board.backlog_status_order AS "backlogStatusOrder",
	board.subtask_depth_limit AS "subtaskDepthLimit",
	board.default_assignee_id AS "defaultAssigneeId",
	board.default_assignee_team_id AS "defaultAssigneeTeamId"`;

export interface TaskRow {
	readonly id: string;
	readonly boardId: string;
	readonly position: number | null;
	readonly number: number | null;
	readonly userId: string | null;
	readonly teamId: string | null;
	readonly title: string;
	readonly description: string | null;
	readonly descriptionHistory: unknown[];
	readonly status: string;
	readonly columnId: string | null;
	readonly priority: string | null;
	readonly milestoneId: string | null;
	readonly archivedAt: Date | null;
	readonly archivedBy: string | null;
	readonly deletedAt: Date | null;
	readonly deletedBy: string | null;
	readonly startDate: Date | null;
	readonly dueDate: Date | null;
	readonly createdAt: Date;
	readonly updatedAt: Date;
}
export const TASK = `task.id, task.board_id AS "boardId", task.position,
	task.number, task.assignee_id AS "userId",
	task.team_assignee_id AS "teamId", task.title, task.description,
	task.description_history AS "descriptionHistory", task.status,
	task.column_id AS "columnId", task.priority,
	task.milestone_id AS "milestoneId", task.archived_at AS "archivedAt",
	task.archived_by AS "archivedBy", task.deleted_at AS "deletedAt",
	task.deleted_by AS "deletedBy", task.start_date AS "startDate",
	task.due_date AS "dueDate", task.created_at AS "createdAt",
	task.updated_at AS "updatedAt"`;

export interface ColumnRow {
	readonly id: string;
	readonly boardId: string;
	readonly name: string;
	readonly slug: string;
	readonly position: number;
	readonly icon: string | null;
	readonly color: string | null;
	readonly isFinal: boolean;
	readonly createdAt: Date;
	readonly updatedAt: Date;
}
export const COLUMN = `"column".id, "column".board_id AS "boardId",
	"column".name, "column".slug, "column".position, "column".icon,
	"column".color, "column".is_final AS "isFinal",
	"column".created_at AS "createdAt", "column".updated_at AS "updatedAt"`;

export interface LabelRow {
	readonly id: string;
	readonly name: string;
	readonly color: string;
	readonly source: string;
	readonly createdAt: Date;
	readonly updatedAt: Date;
	readonly taskId: string | null;
	readonly organizationId: string | null;
}
export const LABEL = `label.id, label.name, label.color, label.source,
	label.created_at AS "createdAt", label.updated_at AS "updatedAt",
	label.task_id AS "taskId", label.organization_id AS "organizationId"`;
