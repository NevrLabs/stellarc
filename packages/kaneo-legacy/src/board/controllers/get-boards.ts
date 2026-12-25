import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { BOARD, type BoardRow } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { listAccessibleResourceIds } from "../../resource-access";
import { isClosedStatus } from "../../task/status-taxonomy";
import { withTasks } from "../queries";

async function getBoards(
  organizationId: string,
  userId: string,
  includeArchived = false,
  teamId?: string | null,
) {
  /*
    KFL-190: archived boards rank LAST. `(archived_at IS NOT NULL)` sorts
    false (active) before true (archived) ascending, so archiving a board
    demotes it without hiding it, and `created_at` keeps a stable order
    within each group.
  */
  const boards = await runSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return yield* withTasks(
        yield* sql<BoardRow>`SELECT ${sql.literal(BOARD)} FROM board
          WHERE organization_id = ${organizationId}
            ${includeArchived ? sql`` : sql`AND archived_at IS NULL`}
          ORDER BY (archived_at IS NOT NULL), created_at`,
      );
    }),
  );

  const accessibleIds = new Set(
    await listAccessibleResourceIds({
      organizationId,
      resourceType: "board",
      userId,
      resourceIds: boards.map((board) => board.id),
      teamId,
    }),
  );

  const boardsWithStatistics = boards
    .filter((board) => accessibleIds.has(board.id))
    .map((board) => {
      /*
        #226: archived tasks are hidden everywhere except the backlog archive
        dropdown, so they must not distort board totals, completion percentage,
        deadline, or timeline span. Archive itself is NOT completion — the
        retained status decides that.
      */
      const activeTasks = board.tasks.filter((task) => task.archivedAt == null);
      const totalTasks = activeTasks.length;
      const completedTasks = activeTasks.filter((task) =>
        isClosedStatus(task.status),
      ).length;
      const completionPercentage =
        totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

      const dueDate = activeTasks.reduce((earliest: Date | null, task) => {
        if (!earliest || (task.dueDate && task.dueDate < earliest))
          return task.dueDate;
        return earliest;
      }, null);

      /**
       * Span of the board on a timeline: from the earliest task start to the
       * latest task due date. `dueDate` above is deliberately left alone — it
       * is the *soonest* deadline and drives the "due" badge, which is a
       * different question from "how long does this board run".
       *
       * Tasks fall back to their due date when they have no start (and vice
       * versa) so a board with only one of the two still occupies a real span
       * rather than disappearing from the timeline.
       */
      let startsAt: Date | null = null;
      let endsAt: Date | null = null;
      for (const task of activeTasks) {
        const taskStart = task.startDate ?? task.dueDate;
        const taskEnd = task.dueDate ?? task.startDate;
        if (taskStart && (!startsAt || taskStart < startsAt))
          startsAt = taskStart;
        if (taskEnd && (!endsAt || taskEnd > endsAt)) endsAt = taskEnd;
      }

      return {
        ...board,
        statistics: {
          completionPercentage,
          totalTasks,
          dueDate,
          startsAt,
          endsAt,
        },
        archivedTasks: [],
        plannedTasks: [],
        triageTasks: [],
        columns: [],
      };
    });

  return boardsWithStatistics;
}

export default getBoards;
