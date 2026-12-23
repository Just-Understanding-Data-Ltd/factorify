/** Keyset pages: newest first, each page starting after the last row of the one before. */
import { Effect, Option, Schema } from "effect";
import type { ControlPlaneError } from "../schemas";
import { refuse } from "../use-case";

const decodeCursor = Schema.decodeOption(Schema.fromJsonString(Schema.Struct({ c: Schema.String, i: Schema.String })));

export const encodeKeysetCursor = (createdAt: string, id: string): string =>
  Buffer.from(JSON.stringify({ c: createdAt, i: id }), "utf8").toString("base64url");

/** The row a page starts after, or none for the first page. A cursor that cannot be read fails with `refusal`. */
export const readKeysetCursor = (
  cursor: string | undefined,
  refusal: string,
): Effect.Effect<{ readonly createdAt: string; readonly id: string } | undefined, ControlPlaneError> =>
  cursor
    ? Option.match(decodeCursor(Buffer.from(cursor, "base64url").toString("utf8")), {
        onNone: () => Effect.fail(refuse("bad_request", refusal)),
        onSome: ({ c, i }) => Effect.succeed({ createdAt: c, id: i }),
      })
    : Effect.succeed(undefined);

/** One page of the rows found with `LIMIT limit + 1`: the extra row says whether there are more. `timeOf` is what they are sorted by. */
export const keysetPage = <Row extends { readonly created_at: string; readonly id: string }>(
  found: ReadonlyArray<Row>,
  limit: number,
  timeOf: (row: Row) => string = ({ created_at }) => created_at,
) => {
  const hasMore = found.length > limit;
  const items = found.slice(0, limit);
  const last = items.at(-1);
  return { items, hasMore, nextCursor: hasMore && last ? encodeKeysetCursor(timeOf(last), last.id) : null };
};
