import { expect, it } from "vitest";
import { paginateOffsetRows, sortDataTableRows } from "./data-table-utils";

it("sorts and offset-paginates rows deterministically for the generalisable DataTable", () => {
  const rows = [
    { id: "r1", score: 72, name: "Bravo" },
    { id: "r2", score: 95, name: "Alpha" },
    { id: "r3", score: 84, name: "Charlie" },
  ];
  const cols = [
    { id: "score", sortValue: (r: (typeof rows)[number]) => r.score },
    { id: "name", sortValue: (r: (typeof rows)[number]) => r.name },
  ];
  const desc = sortDataTableRows(rows, cols, "score", "desc");
  expect(desc.map((r) => r.id)).toEqual(["r2", "r3", "r1"]);

  const ascName = sortDataTableRows(rows, cols, "name", "asc");
  expect(ascName.map((r) => r.id)).toEqual(["r2", "r1", "r3"]);

  const pg = paginateOffsetRows(desc, 2, 2);
  expect(pg.page).toBe(2);
  expect(pg.pageCount).toBe(2);
  expect(pg.items.map((r) => r.id)).toEqual(["r1"]);
});
