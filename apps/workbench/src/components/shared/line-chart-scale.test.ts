import { describe, expect, it } from "vitest";
import { areApart, drawLine, heightOn, onScale, scaleOf, stepAfterKey, strideFor } from "./line-chart-scale";

const COUNTS = { from: 0, to: null };
const SCORES = { from: null, to: 100 };

describe("the scale beside a chart", () => {
  it("marks round numbers, a few of them, from nought to above the highest value", () => {
    expect(scaleOf([3, 13, null, 7], COUNTS)).toEqual({ min: 0, max: 15, ticks: [0, 5, 10, 15] });
    expect(scaleOf([9], COUNTS).ticks).toEqual([0, 2, 4, 6, 8, 10]);
    expect(scaleOf([730], COUNTS).ticks).toEqual([0, 200, 400, 600, 800]);
    expect(scaleOf([48_000], COUNTS).ticks).toEqual([0, 10_000, 20_000, 30_000, 40_000, 50_000]);
  });

  it("never marks half a run, and does not make a mountain of one", () => {
    expect(scaleOf([1, 0, 1], COUNTS).ticks).toEqual([0, 1, 2, 3, 4]);
    expect(scaleOf([0, 0], COUNTS).ticks).toEqual([0, 1, 2, 3, 4]);
    expect(scaleOf([null], COUNTS).ticks).toEqual([0, 1, 2, 3, 4]);
  });

  it("begins below the lowest value where it need not begin at nought, with room under it", () => {
    expect(scaleOf([88, 95, 85], SCORES)).toEqual({ min: 80, max: 100, ticks: [80, 85, 90, 95, 100] });
    expect(scaleOf([61.3, 93, 85], SCORES).ticks).toEqual([50, 60, 70, 80, 90, 100]);
    expect(scaleOf([4, 85], SCORES).ticks).toEqual([0, 20, 40, 60, 80, 100]);
    expect(scaleOf([100, 100], SCORES).ticks).toEqual([96, 97, 98, 99, 100]);
    // Nothing to be near to.
    expect(scaleOf([null], SCORES).ticks).toEqual([0, 20, 40, 60, 80, 100]);
  });

  it("says how far from the top a value stands, in hundredths of the height", () => {
    const scale = { min: 80, max: 100, ticks: [] };
    expect([100, 85, 80].map((value) => heightOn(scale, value))).toEqual([0, 75, 100]);
  });

  it("writes a number in full until the scale reaches ten thousand", () => {
    expect([0, 1500].map((value) => onScale(value, 2000))).toEqual(["0", "1,500"]);
    expect([0, 2500, 20_000].map((value) => onScale(value, 20_000))).toEqual(["0", "2.5k", "20k"]);
  });
});

describe("a line", () => {
  const scale = { min: 0, max: 10, ticks: [] };
  const drawn = (values: ReadonlyArray<number | null>, underWay: number | null = null, count = values.length) => drawLine(values, { scale, count, underWay });

  it("goes through the middle of each step", () => {
    expect(drawn([0, 5, 10, 5])).toEqual({ path: "M12.5 100L37.5 50L62.5 0L87.5 50", open: "", alone: [], last: { x: 87.5, y: 50 } });
  });

  it("is broken where there is no value, and never falls to nought there", () => {
    expect(drawn([5, 5, null, 10, 10]).path).toBe("M10 50L30 50M70 0L90 0");
  });

  it("is a point where there is a value and none beside it", () => {
    expect(drawn([null, 5, null, 10, 10])).toMatchObject({ path: "M70 0L90 0", alone: [{ x: 30, y: 50 }], last: { x: 90, y: 0 } });
    expect(drawn([5])).toEqual({ path: "", open: "", alone: [{ x: 50, y: 50 }], last: { x: 50, y: 50 } });
  });

  it("ends at the step that is under way, and tells the way there apart", () => {
    expect(drawn([5, 5, 0, null, null], 2)).toEqual({ path: "M10 50L30 50", open: "M30 50L50 100", alone: [], last: { x: 50, y: 100 } });
    expect(drawn([5, 0, null, null], 1)).toMatchObject({ path: "", open: "M12.5 50L37.5 100", alone: [] });
    expect(drawn([5, null, 0, null], 2)).toMatchObject({ path: "", open: "", alone: [{ x: 12.5, y: 50 }, { x: 62.5, y: 100 }] });
    // An hour that has begun without a score yet.
    expect(drawn([5, 5, null, null], 2)).toMatchObject({ path: "M12.5 50L37.5 50", open: "", last: { x: 37.5, y: 50 } });
  });

  it("leaves room for the steps that only what it is compared with has", () => {
    expect(drawn([5, 5], null, 4).path).toBe("M12.5 50L37.5 50");
  });

  it("is nothing without a value", () => {
    expect(drawn([null, null])).toEqual({ path: "", open: "", alone: [], last: null });
  });
});

describe("what there is room for", () => {
  it("names the ends of lines only where the names would not touch", () => {
    expect(areApart([10, 60], 9)).toBe(true);
    expect(areApart([60, 10, 55], 9)).toBe(false);
    expect(areApart([10], 9)).toBe(true);
  });

  it("labels steps at a distance that reads well: each day of a week, and each week of a month", () => {
    const DAYS = [1, 2, 7, 14, 28];
    expect([7, 14, 30, 92].map((count) => strideFor(count, DAYS))).toEqual([1, 2, 7, 14]);
    // Never none, however many there are.
    expect(strideFor(900, DAYS)).toBe(28);
  });
});

describe("the keys", () => {
  it("go a step on or back, to either end, and stay on the chart", () => {
    expect(stepAfterKey("ArrowRight", 3, 24)).toBe(4);
    expect(stepAfterKey("ArrowLeft", 3, 24)).toBe(2);
    expect(stepAfterKey("ArrowRight", 23, 24)).toBe(23);
    expect(stepAfterKey("ArrowLeft", 0, 24)).toBe(0);
    expect([stepAfterKey("Home", 3, 24), stepAfterKey("End", 3, 24)]).toEqual([0, 23]);
    expect(stepAfterKey("a", 3, 24)).toBeNull();
  });
});
