import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";

type CommentRow = {
  id: string;
  taskId: string;
  userId: string | null;
  content: string;
  createdAt: Date;
  updatedAt: Date;
  userName: string;
  userImage: string | null;
};

async function getComments(taskId: string) {
  const comments = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<CommentRow>`SELECT activity.id,
          activity.task_id AS "taskId", "user".id AS "userId",
          activity.content, activity.created_at AS "createdAt",
          activity.updated_at AS "updatedAt",
          COALESCE("user".name, activity.external_user_name, 'Unknown')
            AS "userName",
          COALESCE("user".image, activity.external_user_avatar) AS "userImage"
        FROM activity LEFT JOIN "user" ON activity.user_id = "user".id
        WHERE activity.task_id = ${taskId} AND activity.type = 'comment'
          AND activity.content IS NOT NULL
        ORDER BY activity.created_at`,
    ),
  );

  return comments.map(({ userName, userImage, ...comment }) => ({
    ...comment,
    user: { name: userName, image: userImage },
  }));
}

export default getComments;
