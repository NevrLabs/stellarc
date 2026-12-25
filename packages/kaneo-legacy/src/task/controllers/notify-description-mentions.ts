import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import createNotification from "../../notification/controllers/create-notification";
import { parseMentionIds } from "../../utils/parse-mentions";
import ensureTaskFollowers from "./ensure-task-followers";

type NotifyDescriptionMentionsInput = {
  description?: string | null;
  actorId: string;
  taskId: string;
  taskTitle?: string | null;
  actorName?: string | null;
  boardId?: string | null;
  organizationId: string;
};

/** Who is @mentioned, of the members of the organization: a mention follows the
 * task and is notified of it, which is nothing for somebody outside. */
export async function findMentionedMembers(
  content: string | null | undefined,
  organizationId: string,
): Promise<string[]> {
  const mentionedIds = parseMentionIds(content);
  if (mentionedIds.length === 0) return [];
  const members = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ userId: string }>`SELECT user_id AS "userId"
        FROM organization_member
        WHERE organization_id = ${organizationId}
          AND user_id IN ${sql.in(mentionedIds)}`,
    ),
  );
  const memberIds = new Set(members.map((member) => member.userId));
  return mentionedIds.filter((id) => memberIds.has(id));
}

/**
 * Fire task_mention notifications for everyone @mentioned in a description.
 *
 * Extracted so the CREATE path can reuse the exact behaviour the edit path
 * already had. Mentioning someone while writing a new ticket previously
 * notified nobody — create-task never looked at the description — while
 * editing that same description afterwards worked. That split is invisible to
 * a user and made the feature look broken at the first moment they tried it.
 *
 * The author is always excluded: mentioning yourself must not ping you.
 */
export async function notifyDescriptionMentions({
  description,
  actorId,
  taskId,
  taskTitle,
  actorName,
  boardId,
  organizationId,
}: NotifyDescriptionMentionsInput): Promise<string[]> {
  const mentionedIds = (
    await findMentionedMembers(description, organizationId)
  ).filter((id) => id !== actorId);

  await ensureTaskFollowers({ taskId, userIds: mentionedIds });

  for (const mentionedId of mentionedIds) {
    await createNotification({
      userId: mentionedId,
      type: "task_mention",
      eventData: {
        taskTitle: taskTitle ?? null,
        mentionerName: actorName ?? null,
        boardId: boardId ?? null,
        organizationId,
      },
      resourceId: taskId,
      resourceType: "task",
    });
  }

  return mentionedIds;
}
