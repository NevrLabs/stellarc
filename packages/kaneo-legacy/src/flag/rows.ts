export type FlagTypeRow = {
  id: string;
  boardId: string;
  name: string;
  color: string | null;
  icon: string | null;
  position: number;
  createdAt: Date;
  updatedAt: Date;
};

/** The columns of `flag_type` under the API's names, in its key order.
 * A constant, so `sql.literal` may take it: nothing of a request is in it. */
export const FLAG_TYPE = `flag_type.id, flag_type.board_id AS "boardId",
  flag_type.name, flag_type.color, flag_type.icon, flag_type.position,
  flag_type.created_at AS "createdAt", flag_type.updated_at AS "updatedAt"`;

export type TaskFlagRow = {
  id: string;
  taskId: string;
  flagTypeId: string;
  flaggedBy: string | null;
  targetUserId: string | null;
  targetTeamId: string | null;
  note: string | null;
  resolveNote: string | null;
  resolvedAt: Date | null;
  resolvedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
};

/** The same for `task_flag`. */
export const TASK_FLAG = `task_flag.id, task_flag.task_id AS "taskId",
  task_flag.flag_type_id AS "flagTypeId", task_flag.flagged_by AS "flaggedBy",
  task_flag.target_user_id AS "targetUserId",
  task_flag.target_team_id AS "targetTeamId", task_flag.note,
  task_flag.resolve_note AS "resolveNote",
  task_flag.resolved_at AS "resolvedAt", task_flag.resolved_by AS "resolvedBy",
  task_flag.created_at AS "createdAt", task_flag.updated_at AS "updatedAt"`;
