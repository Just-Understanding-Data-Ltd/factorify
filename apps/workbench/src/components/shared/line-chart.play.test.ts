/** Reading a chart as a person does, by pointer, by keys and as a table, without a browser. */
import { Effect, Layer, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { describe, it } from "vitest";
import { button } from "../../testing";
import { LineChart, LineChartProps } from "./line-chart";

/** Four hours of a day, the third of them under way. */
const runs: LineChartProps = {
  title: "Runs by the hour",
  range: "Today",
  compared: "Yesterday",
  steps: ["00:00 to 01:00", "01:00 to 02:00", "02:00 to 03:00, so far", "03:00 to 04:00"].map((title) => ({ title, name: "Wed 23 Dec", compared: "Tue 22 Dec" })),
  ticks: [{ at: 0, text: "00:00", minor: false }],
  underWay: 2,
  lines: [
    { name: "Passed", colour: "good", values: [5, 1200, 3, null], compared: [4, 6, 7, 8] },
    { name: "Turned down or failed", colour: "bad", values: [0, 1, 0, null], compared: [2, 0, 1, 0] },
  ],
  details: [],
  mark: null,
  ends: { from: 0, to: null },
  empty: null,
};
const scores: LineChartProps = {
  ...runs,
  title: "Scores by the hour",
  lines: [{ name: "Average", colour: "plain", values: [86.44, null, 91, null], compared: [null, 80, null, null] }],
  details: [{ name: "Low to high", values: ["71 to 97", null, "91 to 91", null], compared: [null, "78 to 82", null, null] }],
  mark: { name: "Pass mark 85", values: [85] },
  ends: { from: null, to: 100 },
};

const Changed = UiSchema.TaggedEnum({ Changed: {} });
/** A page that shows one chart, and the next numbers for it at a press. */
const Page = Html.component({ name: "Page", props: Schema.Struct({ charts: Schema.NonEmptyArray(LineChartProps) }), model: Schema.Int, message: Changed }).make({
  init: () => 0,
  update: { Changed: ($) => $.model + 1 },
  view: (h, shown) => {
    const { charts } = h.props;
    return h.main.children(LineChart(h, { props: charts[shown] ?? charts[0] }), h.button.on("click", () => Changed.Changed()).children("Next numbers"));
  },
});

type Charts = readonly [LineChartProps, ...ReadonlyArray<LineChartProps>];
const mounted = (charts: Charts) => HtmlPlay.make(Page, { charts });
type Play = Effect.Success<ReturnType<typeof mounted>>;
const reading = (charts: Charts, use: (play: Play) => ReturnType<Play["click"]>) =>
  mounted(charts).pipe(Effect.flatMap(use), Effect.scoped, Effect.provide(TestHtmlHost.layer().pipe(Layer.provideMerge(TestHost.layer()))), Effect.runPromise);

const plot = HtmlLocator.role("slider");
const tooltip = Locator.attr("data-slot", "chart-tooltip");
const step = (index: number) => Locator.attr("data-step", String(index));
const steps = Locator.attr("data-slot", "chart-steps");
const line = Locator.and(Locator.attr("vector-effect"), Locator.attr("d", /^M/));
const cells = (words: string) => Locator.make(`the row of ${words}`, (root) => Locator.all(root, Locator.tag("tr")).filter((tr) => Locator.textOf(tr).startsWith(words)));

describe("the pointer", () => {
  it("shows every line's value at the step it is over, with both days", () =>
    reading([runs], (play) =>
      Effect.gen(function* () {
        yield* play.expect(tooltip).toBeAbsent();
        yield* play.fire(step(1), "pointerenter", { pointerType: "mouse" });
        yield* play.expect(tooltip).toHaveText("01:00 to 02:00Wed 23 DecTue 22 DecPassed1,2006Turned down or failed10");
        yield* play.fire(step(3), "pointerenter", { pointerType: "mouse" });
        // Nothing has come of an hour to come.
        yield* play.expect(tooltip).toHaveText("03:00 to 04:00Wed 23 DecTue 22 DecPassed-8Turned down or failed-0");
        yield* play.fire(steps, "pointerleave", { pointerType: "mouse" });
        yield* play.expect(tooltip).toBeAbsent();
      }),
    ));

  it("leaves the values in view after a tap, until something else is tapped", () =>
    reading([runs], (play) =>
      Effect.gen(function* () {
        yield* play.fire(step(0), "pointerenter", { pointerType: "touch" });
        yield* play.focus(plot);
        yield* play.fire(steps, "pointerleave", { pointerType: "touch" });
        yield* play.expectIgnored();
        yield* play.expect(tooltip).toHaveText(/^00:00 to 01:00/);
        yield* play.blur(plot);
        yield* play.expect(tooltip).toBeAbsent();
      }),
    ));

  it("stays where it is while new numbers come in", () =>
    reading([runs, { ...runs, lines: [{ name: "Passed", colour: "good", values: [5, 1200, 4, null], compared: [] }] }], (play) =>
      Effect.gen(function* () {
        yield* play.fire(step(2), "pointerenter", { pointerType: "mouse" });
        yield* play.expect(tooltip).toHaveText(/Passed37/);
        yield* play.click(button("Next numbers"));
        yield* play.expect(tooltip).toHaveText("02:00 to 03:00, so farWed 23 DecTue 22 DecPassed4-");
      }),
    ));

  it("tells what is not drawn too, and the mark", () =>
    reading([scores], (play) =>
      Effect.gen(function* () {
        yield* play.fire(step(0), "pointerenter", { pointerType: "mouse" });
        yield* play.expect(tooltip).toHaveText("00:00 to 01:00Wed 23 DecTue 22 DecAverage86.4-Low to high71 to 97-Pass mark 85");
      }),
    ));
});

describe("the keys", () => {
  it("go from now to the step before and the first one, and say the values", () =>
    reading([runs], (play) =>
      Effect.gen(function* () {
        yield* play.expect(plot).toHaveAttribute("aria-label", "Runs by the hour");
        yield* play.focus(plot);
        yield* play.expect(tooltip).toHaveText(/^02:00 to 03:00, so far/);
        yield* play.expect(plot).toHaveAttribute("aria-valuenow", "3");
        yield* play.press("ArrowLeft");
        yield* play.expect(plot).toHaveAttribute("aria-valuetext", "01:00 to 02:00, Wed 23 Dec. Passed: 1,200. Turned down or failed: 1. Tue 22 Dec. Passed: 6. Turned down or failed: 0.");
        yield* play.press("Home");
        yield* play.expect(tooltip).toHaveText(/^00:00 to 01:00/);
        yield* play.press("Escape");
        yield* play.expect(tooltip).toBeAbsent();
        yield* play.press("ArrowRight");
        yield* play.expect(tooltip).toHaveText(/^02:00 to 03:00, so far/);
        yield* play.press("a");
        yield* play.expectIgnored();
      }),
    ));
});

describe("the table", () => {
  it("has every value of the chart, and the chart comes back", () =>
    reading([scores], (play) =>
      Effect.gen(function* () {
        yield* play.click(button("Show as a table"));
        yield* play.expect(plot).toBeAbsent();
        yield* play.expect(cells("Today")).toHaveText("TodayYesterday");
        yield* play.expect(cells("00:00 to 01:00")).toHaveText("00:00 to 01:0086.471 to 97--");
        yield* play.expect(cells("01:00 to 02:00")).toHaveText("01:00 to 02:00--8078 to 82");
        yield* play.expect(Locator.tag("caption")).toHaveText("Scores by the hour. Pass mark 85.");
        yield* play.click(button("Show as a chart"));
        yield* play.expect(plot).toExist();
      }),
    ));

  it("names the day of each step where the steps are days, and leaves out what there is nothing to compare with", () =>
    reading([{ ...runs, compared: null, steps: ["Mon 21 Dec", "Tue 22 Dec", "Wed 23 Dec, so far", "Thu 24 Dec"].map((name) => ({ title: null, name, compared: null })), lines: runs.lines.map((line) => ({ ...line, compared: [] })) }], (play) =>
      Effect.gen(function* () {
        yield* play.click(button("Show as a table"));
        yield* play.expect(cells("Mon 21 Dec")).toHaveText("Mon 21 Dec50");
        yield* play.expect(Locator.text("Yesterday")).toBeAbsent();
      }),
    ));
});

describe("a chart of more than one day", () => {
  it("has the same hour under it once for each of them", () =>
    reading([{ ...runs, ticks: [0, 2].map((at) => ({ at, text: "12:00", minor: false })) }], (play) => play.expect(Locator.text("12:00")).toHaveCount(2)));
});

describe("two marks", () => {
  it("are both drawn, also where they are too near to be told apart", () =>
    reading([{ ...scores, mark: { name: "Pass marks 85 to 85.001", values: [85, 85.001] } }], (play) =>
      Effect.gen(function* () {
        yield* play.expect(plot).toExist();
        yield* play.expect(Locator.attr("stroke-dasharray", "6 4")).toHaveCount(2);
      }),
    ));
});

describe("a chart without a line", () => {
  it("says so in its place, over what it is compared with", () =>
    reading([{ ...runs, empty: "No runs yet today" }], (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text("No runs yet today")).toExist();
        yield* play.expect(line).toHaveCount(runs.lines.length);
      }),
    ));
});
