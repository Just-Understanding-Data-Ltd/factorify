import { Schema } from "effect";
import type { SortDirection } from "./data-table-utils";
import { optStr } from "./field-schemas";

/** What every table keeps in the address, so that the view it shows can be shared. */
export const TABLE_URL_SEARCH_FIELDS = {
  q: optStr,
  sort: optStr,
  dir: optStr,
  page: optStr,
  pageSize: optStr,
  cursor: optStr,
} as const;

interface TableUrlProps {
  readonly q?: string | undefined;
  readonly sort?: string | undefined;
  readonly dir?: string | undefined;
  readonly page?: string | undefined;
  readonly pageSize?: string | undefined;
  readonly cursor?: string | undefined;
}

export interface TableUrlState {
  readonly q: string;
  readonly sortKey: string;
  readonly sortDir: SortDirection;
  readonly page: number;
  readonly pageSize: number;
  /** Where the page begins of a list that is read by cursor; none for its first. */
  readonly cursor: string | undefined;
}

/** What the address says of a table; it is ordered by `sortKey` while the address names no column. */
export const readTableUrlState = (props: TableUrlProps, sortKey: string, sortDir: SortDirection = "desc"): TableUrlState => {
  const page = Number.parseInt(props.page ?? "", 10);
  const pageSize = Number.parseInt(props.pageSize ?? "", 10);
  return {
    q: props.q ?? "",
    sortKey: props.sort || sortKey,
    sortDir: props.dir === "asc" || props.dir === "desc" ? props.dir : sortDir,
    page: page > 0 ? page : 1,
    pageSize: pageSize > 0 ? Math.min(200, pageSize) : 25,
    cursor: props.cursor || undefined,
  };
};

/** What a table asks the address to say, and whether that is a new place to go back from. A null takes its key out. */
export const TableChange = Schema.Struct({
  search: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  how: Schema.Literals(["push", "replace"]),
});
export type TableChange = typeof TableChange.Type;

/** Of the pages that the reader came by, those before the one at `cursor`: the browser's own buttons go back and forth among them. */
export const pagesBefore = (history: ReadonlyArray<string>, cursor: string | undefined): ReadonlyArray<string> => {
  const at = history.indexOf(cursor ?? "");
  return at === -1 ? history : history.slice(0, at);
};

/** A list that is read by cursor remembers the pages it came by: on to the page after `next`, or back when it is null. */
export const turnPage = (history: ReadonlyArray<string>, cursor: string | undefined, next: string | null) => {
  const before = pagesBefore(history, cursor);
  return next === null ? { history: before.slice(0, -1), cursor: before.at(-1) } : { history: [...before, cursor ?? ""], cursor: next };
};

interface SearchValues {
  readonly [key: string]: string | null | undefined;
}

/** What an address's search says, less whatever is empty. */
export const filled = (search: SearchValues): Record<string, string> =>
  Object.fromEntries(Object.entries(search).flatMap(([key, value]) => (value ? [[key, value]] : [])));

/** The address's search with `patch` laid over it; a null or an empty value takes its key out. */
export const mergeUrlSearch = (current: SearchValues, patch: SearchValues): Record<string, string> =>
  filled({ ...current, ...patch });
