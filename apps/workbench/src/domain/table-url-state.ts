import { Schema } from "effect";
import type { SortDirection } from "./data-table-utils";

const optStr = Schema.optional(Schema.String);

/**
 * Standard URL query parameters for every DataTable route so any filtered,
 * sorted, or paginated table view is 100% shareable via URL.
 */
export const TABLE_URL_SEARCH_FIELDS = {
  q: optStr,
  sort: optStr,
  dir: optStr,
  page: optStr,
  pageSize: optStr,
  cursor: optStr,
} as const;

export interface TableUrlProps {
  readonly q?: string | undefined;
  readonly sort?: string | undefined;
  readonly dir?: string | undefined;
  readonly page?: string | undefined;
  readonly pageSize?: string | undefined;
  readonly cursor?: string | undefined;
}

export interface TableUrlState {
  readonly q: string;
  readonly sortKey: string | null;
  readonly sortDir: SortDirection;
  readonly page: number;
  readonly pageSize: number;
  readonly cursor: string | undefined;
}

export const readTableUrlState = (
  props: TableUrlProps,
  defaults: {
    readonly sortKey?: string | null;
    readonly sortDir?: SortDirection;
    readonly pageSize?: number;
  } = {},
): TableUrlState => {
  const rawPage = Number.parseInt(props.page ?? "", 10);
  const rawSize = Number.parseInt(props.pageSize ?? "", 10);
  const sortDir: SortDirection =
    props.dir === "asc" || props.dir === "desc" ? props.dir : (defaults.sortDir ?? "desc");
  return {
    q: props.q ?? "",
    sortKey: props.sort !== undefined && props.sort.length > 0 ? props.sort : (defaults.sortKey ?? null),
    sortDir,
    page: Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1,
    pageSize: Number.isFinite(rawSize) && rawSize > 0 ? Math.min(200, rawSize) : (defaults.pageSize ?? 25),
    cursor: props.cursor || undefined,
  };
};

export const pickTableUrlProps = (search: TableUrlProps): Record<string, string> => {
  const out: Record<string, string> = {};
  if (search.q) out.q = search.q;
  if (search.sort) out.sort = search.sort;
  if (search.dir) out.dir = search.dir;
  if (search.page) out.page = search.page;
  if (search.pageSize) out.pageSize = search.pageSize;
  if (search.cursor) out.cursor = search.cursor;
  return out;
};

export const mergeUrlSearch = <T extends Record<string, string | undefined>>(
  current: T,
  patch: Partial<Record<keyof T, string | number | null | undefined>>,
): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(current)) {
    if (typeof v === "string" && v.length > 0) out[k] = v;
  }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || v === null || String(v).length === 0) {
      delete out[k];
    } else {
      out[k] = String(v);
    }
  }
  return out;
};
