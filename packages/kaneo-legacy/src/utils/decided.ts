import { Effect, Schema } from "effect";

/** Rows that decide access are decoded: a column that is missing or renamed is
 * a fault (500), never a rule that silently does not apply. */
export const decided = <A, E, R>(
  row: Schema.Decoder<A>,
  statement: Effect.Effect<ReadonlyArray<unknown>, E, R>,
) =>
  Effect.flatMap(statement, (rows) =>
    Effect.orDie(Schema.decodeUnknownEffect(Schema.Array(row))(rows)),
  );

export const RoleRow = Schema.Struct({ role: Schema.NullOr(Schema.String) });
