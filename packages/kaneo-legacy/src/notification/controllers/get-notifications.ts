import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import { listAccessibleResourceIds } from "../../resource-access";
import { NOTIFICATION, type NotificationRow } from "../rows";

type InboxRow = NotificationRow & {
  boardId: string | null;
  boardName: string | null;
  organizationId: string | null;
  taskStatus: string | null;
  taskStatusName: string | null;
  taskStatusIcon: string | null;
  taskStatusIsFinal: boolean | null;
  flagColor: string | null;
  flagName: string | null;
};

/** The boards of these rows that the user may see. */
async function visibleBoardIds(userId: string, rows: readonly InboxRow[]) {
  const boards = new Map<string, Set<string>>();
  for (const { boardId, organizationId } of rows) {
    if (!boardId || !organizationId) continue;
    const ids = boards.get(organizationId) ?? new Set();
    boards.set(organizationId, ids.add(boardId));
  }
  const visible = new Set<string>();
  for (const [organizationId, ids] of boards) {
    for (const id of await listAccessibleResourceIds({
      organizationId,
      resourceType: "board",
      userId,
      resourceIds: [...ids],
    }))
      visible.add(id);
  }
  return visible;
}

async function getNotifications(userId: string) {
  // The task's newest UNRESOLVED flag drives the colour + label shown on flag
  // notifications. A task can carry several active flags; the most recent one
  // is the freshest signal, so it wins.
  const rows = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<InboxRow>`SELECT ${sql.literal(NOTIFICATION)},
          board.id AS "boardId", board.name AS "boardName",
          board.organization_id AS "organizationId",
          task.status AS "taskStatus", "column".name AS "taskStatusName",
          "column".icon AS "taskStatusIcon",
          "column".is_final AS "taskStatusIsFinal",
          flag.color AS "flagColor", flag.name AS "flagName"
        FROM notification
          LEFT JOIN task ON notification.resource_id = task.id
            AND notification.resource_type = 'task'
          LEFT JOIN board ON task.board_id = board.id
          LEFT JOIN "column" ON task.column_id = "column".id
          LEFT JOIN LATERAL (
            SELECT flag_type.color, flag_type.name
            FROM task_flag JOIN flag_type ON task_flag.flag_type_id = flag_type.id
            WHERE task_flag.task_id = task.id AND task_flag.resolved_at IS NULL
            ORDER BY task_flag.created_at DESC LIMIT 1) flag ON true
        WHERE notification.user_id = ${userId}
        ORDER BY notification.created_at DESC
        LIMIT 50`,
    ),
  );

  // What the task is like now is only for who may still see its board. A task
  // that is not visible looks like one that no longer exists.
  const visible = await visibleBoardIds(userId, rows);

  return rows.map(
    ({
      boardId,
      boardName,
      organizationId,
      taskStatus,
      taskStatusName,
      taskStatusIcon,
      taskStatusIsFinal,
      flagColor,
      flagName,
      ...notification
    }) => {
      if (!boardId || !visible.has(boardId)) {
        return notification;
      }

      const existing =
        notification.eventData &&
        typeof notification.eventData === "object" &&
        !Array.isArray(notification.eventData)
          ? (notification.eventData as Record<string, unknown>)
          : {};

      return {
        ...notification,
        eventData: {
          ...existing,
          boardId: boardId ?? existing.boardId ?? null,
          boardName: boardName ?? existing.boardName ?? null,
          organizationId: organizationId ?? existing.organizationId ?? null,
          // Current status of the ticket, resolved live at read time so the
          // inbox reflects moves that happened after the notification fired.
          taskStatus: taskStatus ?? existing.taskStatus ?? null,
          // Per-board display label; falls back to the raw slug when the task
          // has no column (e.g. Backlog) so the UI always has something to show.
          taskStatusName:
            taskStatusName ?? taskStatus ?? existing.taskStatusName ?? null,
          // Column icon + final flag let the inbox render the same status icon
          // the board uses, instead of a text label.
          taskStatusIcon: taskStatusIcon ?? existing.taskStatusIcon ?? null,
          taskStatusIsFinal:
            taskStatusIsFinal ?? existing.taskStatusIsFinal ?? false,
          // Flag colour + name for flag notifications. The subscriber only
          // stored flagTypeName (no colour), so both are resolved live from the
          // task's active flag — which also keeps them current if recoloured.
          flagTypeName: existing.flagTypeName ?? flagName ?? null,
          flagTypeColor: flagColor ?? existing.flagTypeColor ?? null,
        },
      };
    },
  );
}

export default getNotifications;
