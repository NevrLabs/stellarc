import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { TIME_ENTRY, type TimeEntryRow } from "../rows";
import getTimeEntry from "./get-time-entry";

type UpdateTimeEntryParams = {
  timeEntryId: string;
  startTime: Date;
  endTime?: Date;
  description?: string;
};

async function updateTimeEntry(params: UpdateTimeEntryParams) {
  const { timeEntryId, startTime, endTime, description } = params;

  const existingTimeEntry = await getTimeEntry(timeEntryId);

  if (!existingTimeEntry) {
    throw new HTTPException(404, {
      message: "Time entry not found",
    });
  }

  const effectiveEndTime = endTime ?? existingTimeEntry.endTime;

  if (effectiveEndTime && startTime.getTime() > effectiveEndTime.getTime()) {
    throw new HTTPException(400, {
      message:
        "Start time cannot be after end time. Please adjust the time range.",
    });
  }

  let duration: number | null = null;
  if (effectiveEndTime) {
    duration = Math.floor(
      (effectiveEndTime.getTime() - startTime.getTime()) / 1000,
    ); // duration in seconds
  }

  const [updatedTimeEntry] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TimeEntryRow>`UPDATE time_entry SET ${sql.update({
        start_time: PgTypes.timestamp(startTime),
        end_time: PgTypes.timestamp(effectiveEndTime),
        duration,
        ...(description !== undefined && { description }),
        updated_at: PgTypes.timestamp(new Date()),
      })} WHERE id = ${timeEntryId} RETURNING ${sql.literal(TIME_ENTRY)}`,
    ),
  );

  return updatedTimeEntry;
}

export default updateTimeEntry;
