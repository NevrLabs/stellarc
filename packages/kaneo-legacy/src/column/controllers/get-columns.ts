import { runSql } from "../../database/effect-sql";
import { listColumns } from "../queries";

async function getColumns(boardId: string) {
  return runSql(listColumns(boardId));
}

export default getColumns;
