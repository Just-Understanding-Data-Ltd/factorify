import type { RunRow } from "@wb/lib/types";

/**
 * The rows of a list that somebody is at work in: those that were there when they began, in the same places, with what
 * is new of each. `added` is how many runs belong to the list now and are not shown. The runs that only moved up from
 * the next page, since others have left this one, do not count. Without `held` rows the list is what was read last.
 */
export const inTheirPlaces = (held: ReadonlyArray<RunRow> | null, read: ReadonlyArray<RunRow>): { readonly rows: ReadonlyArray<RunRow>; readonly added: number } => {
  if (held === null) return { rows: read, added: 0 };
  const now = new Map(read.map((run) => [run.id, run]));
  const shown = new Set(held.map(({ id }) => id));
  const oldest = held.at(-1)?.created_at ?? "";
  return {
    rows: held.map((run) => now.get(run.id) ?? run),
    added: read.filter((run) => !shown.has(run.id) && run.created_at >= oldest).length,
  };
};
