import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";
import { getResourcePrivilege, privilegeAllows } from "../resource-access";

const MemberRow = Schema.Struct({
  userId: Schema.String,
  boardId: Schema.String,
  organizationId: Schema.String,
});

/**
 * Who of these users may hear about a task: the members of its organization
 * who may see its board. An assignment, a follow or a mention outlives both.
 *
 * The rows decide access, so they are decoded: a column that is missing is a
 * fault, never a rule that silently does not apply.
 */
export async function whoMaySeeTask(
  taskId: string,
  userIds: string[],
): Promise<string[]> {
  if (userIds.length === 0) return [];
  const members = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      Effect.flatMap(
        sql`SELECT member.user_id AS "userId", board.id AS "boardId",
            board.organization_id AS "organizationId"
          FROM task JOIN board ON task.board_id = board.id
            JOIN organization_member member
              ON member.organization_id = board.organization_id
          WHERE task.id = ${taskId} AND member.user_id IN ${sql.in(userIds)}`,
        (rows) =>
          Effect.orDie(
            Schema.decodeUnknownEffect(Schema.Array(MemberRow))(rows),
          ),
      ),
    ),
  );

  const seeing = new Set<string>();
  for (const { userId, boardId, organizationId } of members) {
    const privilege = await getResourcePrivilege({
      organizationId,
      resourceType: "board",
      resourceId: boardId,
      userId,
    });
    if (privilegeAllows(privilege, "view")) seeing.add(userId);
  }
  return userIds.filter((id) => seeing.has(id));
}
