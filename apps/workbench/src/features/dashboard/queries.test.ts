import { Effect, Layer, Stream } from "effect";
import { TestClock } from "effect/testing";
import { TestQuery } from "effect/ui/testing";
import { expect, it, vi } from "vitest";
import { type DateRange, readDateRange } from "../../lib/date-range";
import type { OutcomesData } from "../../lib/types";
import { outcomes } from "../../testing/fixtures";
import { OutcomesQuery } from "./queries";

/** Shows a range for ten minutes, and gives what the control plane was asked for. */
const tenMinutesOf = (range: DateRange, answer: () => Response) => {
  const asked: Array<string> = [];
  vi.stubGlobal("fetch", (url: string) => {
    asked.push(url);
    return Promise.resolve(answer());
  });
  return Effect.gen(function* () {
    yield* OutcomesQuery.changes({ range, timeZone: "Europe/London" }).pipe(Stream.runDrain, Effect.forkChild({ startImmediately: true }));
    // An answer comes by promise, for which no clock waits.
    for (let seconds = 0; seconds < 600; seconds += 10) {
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve)));
      yield* TestClock.adjust("10 seconds");
    }
    return asked;
  }).pipe(Effect.scoped, Effect.provide(OutcomesQuery.layer.pipe(Layer.provideMerge(TestQuery.layer()), Layer.provideMerge(TestClock.layer()))), Effect.runPromise);
};
const of = (search: Parameters<typeof readDateRange>[0]) => readDateRange(search, "2026-12-23");
const answered = (over: Partial<OutcomesData>) => () => Response.json({ ...outcomes, ...over });

it("asks for the days of a range, those it is compared with, and where the reader is", async () => {
  const [first = ""] = await tenMinutesOf(of({ range: "last-7-days" }), answered({}));
  const { pathname, searchParams } = new URL(first, "http://workbench");
  expect(pathname).toBe("/v1/analytics/outcomes");
  expect(Object.fromEntries(searchParams)).toEqual({ from: "2026-12-17", to: "2026-12-23", timeZone: "Europe/London", compareFrom: "2026-12-10", compareTo: "2026-12-16" });
});

it("leaves out what a range does not have", async () => {
  const [first = ""] = await tenMinutesOf(of({ range: "all-time" }), answered({ compared: null }));
  expect(Object.fromEntries(new URL(first, "http://workbench").searchParams)).toEqual({ to: "2026-12-23", timeZone: "Europe/London" });
});

it("asks again while the range holds now, more seldom the longer its steps are", async () => {
  const times = async (by: OutcomesData["by"]) => (await tenMinutesOf(of({}), answered({ by }))).length;
  expect(await times("hour")).toBe(61);
  expect(await times("day")).toBe(21);
  expect(await times("week")).toBe(3);
  expect(await times("month")).toBe(3);
});

it("asks once for a range that is over", async () => {
  expect(await tenMinutesOf(of({ range: "yesterday" }), answered({ until: outcomes.range.end }))).toHaveLength(1);
});

it("asks again after it went wrong", async () => {
  const [first, ...again] = await tenMinutesOf(of({ range: "yesterday" }), () => Response.json({ error: "Busy" }, { status: 500 }));
  expect(first).toBeDefined();
  expect(again.length).toBeGreaterThan(10);
});
