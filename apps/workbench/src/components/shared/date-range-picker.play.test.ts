/** Choosing days as a person does, without a browser. The page around it keeps what was chosen. */
import { Effect, Layer, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay, TestHtmlHost, TestMediaQueries } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { describe, it } from "vitest";
import { DateRange, readDateRange } from "../../lib/date-range";
import { button } from "../../testing";
import { DateRangePicker } from "./date-range-picker";

// A Wednesday.
const TODAY = "2026-12-23";

const Chosen = UiSchema.TaggedEnum({ Chosen: { range: DateRange } });
const Page = Html.component({ name: "Page", props: Schema.Struct({ range: DateRange }), model: DateRange, message: Chosen }).make({
  init: ({ props }) => props.range,
  update: { Chosen: (_, { range }) => range },
  view: (h, range) =>
    h.main.children(
      DateRangePicker(h, { props: { range, today: TODAY }, onEmit: { Chose: ({ range: chosen }) => Chosen.Chosen({ range: chosen }) } }),
      h.output.children([range.name ?? "own days", range.from ?? "the first run", range.to, range.compare].join(" ")),
    ),
});

type Search = Parameters<typeof readDateRange>[0];
const mounted = (search: Search) => HtmlPlay.make(Page, { range: readDateRange(search, TODAY) });
type Play = Effect.Success<ReturnType<typeof mounted>>;

const onPage = (search: Search, use: (play: Play) => ReturnType<Play["click"]>, wide = true) =>
  Effect.gen(function* () {
    yield* TestMediaQueries.set("(min-width: 48rem)", wide);
    yield* use(yield* mounted(search));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(TestHtmlHost.layer(), TestMediaQueries.layer).pipe(Layer.provideMerge(TestHost.layer()))), Effect.runPromise);

const chosen = Locator.tag("output");
const panel = HtmlLocator.role("dialog", { name: "Choose the days" });
const day = (words: string) => button(new RegExp(`\\b${words}$`));
const from = HtmlLocator.label("From");
const to = HtmlLocator.label("To");
const marked = Locator.make("the days that are marked", (root) => Locator.all(root, Locator.attr("data-in-range")));

describe("the button and its arrows", () => {
  it("say the days, and go a range back and forward, but not past today", () =>
    onPage({ range: "last-week" }, (play) =>
      Effect.gen(function* () {
        yield* play.expect(button(/^Last week/)).toHaveText(/14 to 20 Dec 2026/);
        yield* play.click(button("Back to 7 to 13 Dec 2026"));
        yield* play.expect(chosen).toHaveText("own days 2026-12-07 2026-12-13 before");
        yield* play.expect(button("7 to 13 Dec 2026")).toExist();
        yield* play.click(button("On to Last week"));
        yield* play.click(button("On to This week"));
        yield* play.expect(chosen).toHaveText("this-week 2026-12-21 2026-12-27 before");
        yield* play.expect(button(/^This week/)).toHaveText(/21 to 23 Dec 2026/);
        yield* play.expect(button("There is nothing after today yet")).toHaveAttribute("aria-disabled", "true");
      }),
    ));
});

describe("a usual range", () => {
  it("counts at once, closes the panel and is marked when it is opened again", () =>
    onPage({}, (play) =>
      Effect.gen(function* () {
        yield* play.expect(panel).toBeAbsent();
        yield* play.click(button(/^Today/));
        yield* play.expect(panel).toExist();
        yield* play.expect(HtmlLocator.role("button", { name: "Today" })).toHaveAttribute("aria-pressed", "true");
        yield* play.click(button("Last 7 days"));
        yield* play.expect(chosen).toHaveText("last-7-days 2026-12-17 2026-12-23 before");
        yield* play.expect(panel).toBeAbsent();
        yield* play.click(button(/^Last 7 days/));
        yield* play.expect(HtmlLocator.role("button", { name: "Last 7 days" })).toHaveAttribute("aria-pressed", "true");
      }),
    ));

  it("is compared with what was chosen in the panel", () =>
    onPage({ range: "yesterday" }, (play) =>
      Effect.gen(function* () {
        yield* play.click(button(/^Yesterday/));
        yield* play.click(button("The same days a year ago"));
        yield* play.expect(chosen).toHaveText("yesterday 2026-12-22 2026-12-22 before");
        yield* play.click(button("Last month"));
        yield* play.expect(chosen).toHaveText("last-month 2026-11-01 2026-11-30 year");
      }),
    ));
});

describe("days of one's own", () => {
  it("are two clicks in the calendar, and count with Apply", () =>
    onPage({}, (play) =>
      Effect.gen(function* () {
        yield* play.click(button(/^Today/));
        yield* play.click(day("5 December 2026"));
        // The calendar waits for the last day, and the fields say so.
        yield* play.expect(from).toHaveValue("05/12/2026");
        yield* play.expect(to).toHaveValue("");
        yield* play.expect(panel).toHaveText(/Choose the last day/);
        yield* play.fire(day("9 December 2026"), "pointerenter", { pointerType: "mouse", clientX: 0, clientY: 0, buttons: 0 });
        yield* play.expect(marked).toHaveCount(5);
        yield* play.click(day("12 December 2026"));
        yield* play.expect(to).toHaveValue("12/12/2026");
        yield* play.expect(panel).toHaveText(/8 days/);
        yield* play.expect(chosen).toHaveText("today 2026-12-23 2026-12-23 before");
        yield* play.click(button("Apply"));
        yield* play.expect(chosen).toHaveText("own days 2026-12-05 2026-12-12 before");
        yield* play.expect(panel).toBeAbsent();
      }),
    ));

  it("are one day when only the first was chosen", () =>
    onPage({}, (play) =>
      Effect.gen(function* () {
        yield* play.click(button(/^Today/));
        yield* play.click(day("5 December 2026"));
        yield* play.click(button("Apply"));
        yield* play.expect(chosen).toHaveText("own days 2026-12-05 2026-12-05 before");
      }),
    ));

  it("can be typed in, and the calendar goes to them", () =>
    onPage({}, (play) =>
      Effect.gen(function* () {
        yield* play.click(button(/^Today/));
        yield* play.type(from, "1/9/2026");
        yield* play.keydown(from, "Enter");
        yield* play.expect(day("1 September 2026")).toHaveAttribute("data-range-start");
        yield* play.expect(panel).toHaveText(/September 2026.*October 2026/);
        yield* play.type(to, "2026-09-15");
        yield* play.keydown(to, "Enter");
        yield* play.expect(to).toHaveValue("15/09/2026");
        yield* play.expect(panel).toHaveText(/September 2026.*October 2026/);
        yield* play.type(to, "31/12/2026");
        yield* play.keydown(to, "Enter");
        yield* play.expect(to).toHaveValue("23/12/2026");
        yield* play.expect(panel).toHaveText(/November 2026.*December 2026/);
        yield* play.type(to, "15/09/2026");
        yield* play.keydown(to, "Enter");
        yield* play.click(button("Apply"));
        yield* play.expect(chosen).toHaveText("own days 2026-09-01 2026-09-15 before");
      }),
    ));

  it("can be clicked and then typed", () =>
    onPage({}, (play) =>
      Effect.gen(function* () {
        yield* play.click(button(/^Today/));
        yield* play.click(day("5 December 2026"));
        yield* play.type(to, "12/12/2026");
        yield* play.keydown(to, "Enter");
        yield* play.expect(from).toHaveValue("05/12/2026");
        yield* play.expect(marked).toHaveCount(8);
        // The next click begins anew.
        yield* play.click(day("1 December 2026"));
        yield* play.expect(from).toHaveValue("01/12/2026");
        yield* play.expect(to).toHaveValue("");
      }),
    ));

  it("change nothing with Cancel", () =>
    onPage({}, (play) =>
      Effect.gen(function* () {
        yield* play.click(button(/^Today/));
        yield* play.click(day("5 December 2026"));
        yield* play.click(day("12 December 2026"));
        yield* play.click(HtmlLocator.role("switch", { name: "Compare with" }));
        yield* play.click(button("Cancel"));
        yield* play.expect(panel).toBeAbsent();
        yield* play.expect(chosen).toHaveText("today 2026-12-23 2026-12-23 before");
        yield* play.click(button(/^Today/));
        yield* play.expect(from).toHaveValue("23/12/2026");
        yield* play.expect(HtmlLocator.role("switch", { name: "Compare with" })).toBeChecked();
      }),
    ));

  it("are no days to come", () =>
    onPage({}, (play) =>
      Effect.gen(function* () {
        yield* play.click(button(/^Today/));
        yield* play.expect(day("23 December 2026")).toHaveAttribute("aria-current", "date");
        yield* play.expect(day("24 December 2026")).toBeDisabled();
        yield* play.expect(button("Next month")).toBeDisabled();
      }),
    ));
});

describe("what the days are compared with", () => {
  it("is said by its dates, and can be the year before or nothing", () =>
    onPage({ range: "last-month" }, (play) =>
      Effect.gen(function* () {
        yield* play.click(button(/^Last month/));
        yield* play.expect(panel).toHaveText(/1 to 31 Oct 2026/);
        yield* play.click(button("The same days a year ago"));
        yield* play.expect(panel).toHaveText(/1 to 30 Nov 2025/);
        yield* play.click(button("Apply"));
        // It is still last month, and moves with the days.
        yield* play.expect(chosen).toHaveText("last-month 2026-11-01 2026-11-30 year");
        yield* play.click(button(/^Last month/));
        yield* play.click(HtmlLocator.role("switch", { name: "Compare with" }));
        yield* play.expect(Locator.text("1 to 30 Nov 2025")).toBeAbsent();
        yield* play.click(button("Apply"));
        yield* play.expect(chosen).toHaveText("last-month 2026-11-01 2026-11-30 none");
      }),
    ));

  it("is nothing for all time", () =>
    onPage({ range: "all-time" }, (play) =>
      Effect.gen(function* () {
        yield* play.click(button("All time"));
        yield* play.expect(panel).toHaveText(/Nothing came before all time/);
        yield* play.expect(HtmlLocator.role("switch", { name: "Compare with" })).toBeDisabled();
        yield* play.expect(from).toHaveValue("");
      }),
    ));
});

describe("the calendar", () => {
  it("shows two months beside each other, and one where there is no room", async () => {
    const months = Locator.tag("table");
    await onPage({}, (play) => play.click(button(/^Today/)).pipe(Effect.andThen(play.expect(months).toHaveCount(2)), Effect.andThen(play.expect(panel).toHaveText(/November 2026.*December 2026/))));
    await onPage({}, (play) => play.click(button(/^Today/)).pipe(Effect.andThen(play.expect(months).toHaveCount(1)), Effect.andThen(play.expect(panel).toHaveText(/December 2026/))), false);
  });

  it("works from the keyboard", () =>
    onPage({ range: "yesterday" }, (play) =>
      Effect.gen(function* () {
        yield* play.click(button(/^Yesterday/));
        // This is where the browser puts the focus when the panel opens.
        const last = day("22 December 2026");
        yield* play.expect(last).toHaveAttribute("autofocus");
        yield* play.focus(last);
        yield* play.press("ArrowUp");
        yield* play.press("ArrowRight");
        yield* play.expect(day("16 December 2026")).toBeFocused();
        yield* play.press("PageUp");
        yield* play.press("PageUp");
        // That month was not in view.
        yield* play.expect(day("16 October 2026")).toBeFocused();
        yield* play.click(day("16 October 2026"));
        yield* play.press("ArrowDown");
        yield* play.expect(marked).toHaveCount(8);
        // Escape takes the first day back, and leaves the panel open.
        yield* play.press("Escape");
        yield* play.expect(from).toHaveValue("22/12/2026");
        yield* play.expect(panel).toExist();
      }),
    ));
});
