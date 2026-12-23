import { expect, it } from "vitest";
import { runRow } from "../../testing/fixtures";
import { inTheirPlaces } from "./held-rows";

const at = (id: string, minute: number, status = "running") => runRow({ id, status, created_at: `2026-12-21T07:${String(minute).padStart(2, "0")}:00Z` });
const held = [at("c", 30), at("b", 20), at("a", 10)];
const idsOf = (runs: ReadonlyArray<{ readonly id: string }>) => runs.map(({ id }) => id);

it("shows what was read last when nobody is at work in the list", () => {
  expect(inTheirPlaces(null, held)).toEqual({ rows: held, added: 0 });
});

it("keeps every row in its place, says what is new of it, and counts the runs that are not shown yet", () => {
  const { rows, added } = inTheirPlaces(held, [at("e", 50), at("d", 40), at("c", 30, "passed"), at("b", 20), at("a", 10)]);
  expect([idsOf(rows), rows[0]?.status, added]).toEqual([["c", "b", "a"], "passed", 2]);
});

it("keeps a run that the list has no more, and does not take one from the next page for new", () => {
  const { rows, added } = inTheirPlaces(held, [at("c", 30), at("a", 10), at("older", 5)]);
  expect([idsOf(rows), added]).toEqual([["c", "b", "a"], 0]);
});

it("counts a run that came to belong between those shown", () => {
  expect(inTheirPlaces(held, [at("c", 30), at("late", 25), at("b", 20), at("a", 10)]).added).toBe(1);
});
