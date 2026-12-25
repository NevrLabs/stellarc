import { runSql } from "../../database/effect-sql";
import { findLabel, requireTask } from "../queries";

/** The label, or `undefined`: the route has refused an unknown id already. */
async function getLabel(id: string, userId: string) {
  const [label] = await runSql(findLabel(id));
  if (label?.taskId) await requireTask(label.taskId, userId, "view");

  return label;
}

export default getLabel;
