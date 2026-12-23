import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { readTableUrlState, TABLE_URL_SEARCH_FIELDS, TableChange } from "../../lib/table-url-state";
import { button, choice, click, row } from "../../testing";
import { DataTable } from "./data-table";

const { and, attr, inside, tag, text } = Locator;
const heading = (name: string) => HtmlLocator.role("columnheader", { name });

const Message = UiSchema.TaggedEnum({ Changed: { change: TableChange }, Opened: { id: Schema.String }, Turned: { next: Schema.NullOr(Schema.String) } });
const towns = [
  { id: "bree", name: "Bree", people: 900, note: "" },
  { id: "dale", name: "Dale", people: 40, note: "Rebuilt" },
  ...Array.from({ length: 10 }, (_, index) => ({ id: `farm-${index}`, name: `Farm ${index}`, people: index, note: "" })),
];

const Props = Schema.Struct({
  ...TABLE_URL_SEARCH_FIELDS,
  few: Schema.optional(Schema.Boolean),
  /** Whether the list is read by cursor, and more of it follows. */
  more: Schema.optional(Schema.Boolean),
});

/** Shows a list of towns, and what the table last asked for. */
const Towns = Html.component({ name: "Towns", props: Props, model: Schema.String, message: Message }).make({
  init: () => "",
  update: (_, message) =>
    Message.match(message, {
      Changed: ({ change }) => Object.entries(change.search).map(([key, value]) => `${key}=${value ?? "none"}`).join(" "),
      Opened: ({ id }) => `opened ${id}`,
      Turned: ({ next }) => `turned to ${next ?? "the one before"}`,
    }),
  view: (h, asked) =>
    h.div.children(
      h.output.children(asked),
      DataTable(h, {
        rows: h.props.few ? towns.slice(0, 2) : towns,
        rowKey: ({ id }) => id,
        noun: "town",
        columns: [
          { id: "name", header: "Town", sortValue: ({ name }) => name, render: ({ name }) => name },
          { id: "people", header: "People", align: "right", sortValue: ({ people }) => people, render: ({ people }) => String(people) },
          { id: "note", header: "Note", render: ({ note }) => note || null },
          { id: "visit", header: "What to do", headerHidden: true, render: () => "Visit" },
        ],
        search: { placeholder: "Search towns", words: ({ name }) => [name] },
        cursor: h.props.more === undefined ? undefined : { history: [], page: { hasMore: h.props.more, nextCursor: h.props.more ? "c2" : null }, onTurn: (next) => Message.Turned({ next }) },
        url: readTableUrlState(h.props, "people"),
        onChange: (change) => Message.Changed({ change }),
        onRowClick: ({ id }) => Message.Opened({ id }),
      }),
    ),
});
const open = (props: typeof Props.Type = {}) => HtmlScene.start(Towns, props);
const asked = tag("output");

describe("the table", () => {
  it("says by which column it is ordered, and asks for another order by a heading", () => {
    open().expect(heading("People")).toHaveAttribute("aria-sort", "descending").expect(heading("Town")).toHaveAttribute("aria-sort", "none").expect(heading("Note")).toHaveAttribute("aria-sort", false);
    open({ dir: "asc" }).expect(heading("People")).toHaveAttribute("aria-sort", "ascending");
    // A heading is a button, so that the keyboard gets to it.
    open().click(button("People")).expect(asked).toHaveText("sort=people dir=asc page=none").click(button("Town")).expect(asked).toHaveText("sort=name dir=asc page=none");
    open().expect(button("Note")).toBeAbsent();
  });

  it("has each value say what it is, for where there is no room for columns", () => {
    const cell = (words: string) => tag("td").pipe(and(text(words)), inside(row("Dale")));
    open().expect(cell("40")).toHaveAttribute("data-label", "People").expect(cell("Rebuilt")).toHaveAttribute("data-label", "Note");
    // The first says which row it is, and a button needs no other name.
    open().expect(cell("Dale")).toHaveAttribute("data-label", false).expect(cell("Visit")).toHaveAttribute("data-label", false);
  });

  it("opens a row that is clicked, and leaves a click for a new tab to the browser", () => {
    open().click(row("Dale")).expect(asked).toHaveText("opened dale");
    for (const other of [{ meta: true }, { ctrl: true }, { shift: true }, { alt: true }, { button: 1 }]) open().fire(row("Dale"), "click", click(other)).expectIgnored();
  });

  it("counts what it lists, and has pages only when there are more rows than fit on one", () => {
    open({ pageSize: "10" }).expect(text("1-10 of 12 towns")).toExist().expect(text("Page 1 of 2")).toExist().expect(button("Previous")).toBeDisabled().click(button("Next")).expect(asked).toHaveText("page=2");
    open({ pageSize: "10" }).change(choice("50"), "50").expect(asked).toHaveText("pageSize=50 page=none");
    // Fewer to a page can still be asked for.
    open({ pageSize: "50" }).expect(text("12 towns")).toExist().expect(choice("50")).toExist().expect(button("Next")).toBeAbsent();
    open({ few: true }).expect(text("2 towns")).toExist().expect(choice("50")).toBeAbsent().expect(button("Next")).toBeAbsent();
  });

  it("offers to take back a search that finds nothing", () => {
    open({ q: "farm" }).expect(text("10 towns")).toExist().expect(button("Clear search")).toBeAbsent();
    open({ q: "zzz" }).expect(text("No records match")).toExist().click(button("Clear search")).expect(asked).toHaveText("q=none page=none");
  });

  // Which pages came before is forgotten when the browser loads a page again, and there was no way back.
  it("read by cursor, goes back to the first page from one that was opened by its address", () => {
    open({ more: true, cursor: "c1" }).expect(text("12 towns on this page, and there are more pages")).toExist().click(button("First page")).expect(asked).toHaveText("turned to the one before");
    open({ more: true }).expect(button("First page")).toBeAbsent().expect(button("Previous")).toBeDisabled().click(button("Next")).expect(asked).toHaveText("turned to c2");
    open({ more: false }).expect(text("12 towns on this page")).toExist().expect(button("Previous")).toBeAbsent().expect(button("Next")).toBeAbsent();
  });

  it("scrolls with the page, not in a box of its own", () => {
    open().expect(attr("class", /overflow-(x-|y-)?(auto|scroll|hidden)|max-h-/)).toBeAbsent();
  });
});
