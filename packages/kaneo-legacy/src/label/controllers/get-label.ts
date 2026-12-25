import { runSql } from "../../database/effect-sql";
import { findLabel } from "../queries";

/** The label, or `undefined`: the route has refused an unknown id already. */
async function getLabel(id: string) {
  const [label] = await runSql(findLabel(id));

  return label;
}

export default getLabel;
