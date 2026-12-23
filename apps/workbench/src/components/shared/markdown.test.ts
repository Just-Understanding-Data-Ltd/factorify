import { Schema } from "effect";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { Answered } from "../../testing";
import { MarkdownText } from "./markdown";

const { attr, tag, text } = Locator;
const { role } = HtmlLocator;

/** Draws each text as a message of its own, all in one view. */
const Page = Html.component({ name: "Page", props: Schema.Struct({ said: Schema.Array(Schema.String) }), model: Schema.Struct({}), message: Answered }).make({
  init: () => ({}),
  update: ($) => $,
  view: (h) => h.div.children(h.props.said.map((text, index) => MarkdownText(h, { id: `m${index}`, text }))),
});
const shown = (...lines: ReadonlyArray<string>) => HtmlScene.start(Page, { said: [lines.join("\n")] });
const wordsOf = (scene: ReturnType<typeof shown>, name: string) => scene.all(tag(name)).map(Locator.textOf);

describe("Markdown an agent wrote", () => {
  it("is shown as headings, lists, quotes, code and tables", () => {
    const scene = shown(
      "## What I found", "", "The *moon* pulls the **sea**, see `tides.md`.", "",
      "1. High tide", "2. Low tide", "", "- [x] Checked", "- [ ] Still open", "", "> A quote", "", "---", "",
      "| Place | Height |", "| --- | ---: |", "| Bay | 3 m |",
    );
    scene
      .expect(role("heading", { name: "What I found", level: 2 })).toExist()
      .expect(tag("em")).toHaveText("moon").expect(tag("strong")).toHaveText("sea").expect(tag("code")).toHaveText("tides.md")
      .expect(tag("blockquote")).toHaveText("A quote").expect(tag("hr")).toExist()
      .expect(role("checkbox", { checked: true })).toHaveCount(1).expect(role("checkbox", { checked: false })).toHaveCount(1)
      .expect(role("columnheader", { name: "Height" })).toHaveStyle({ "text-align": "right" });
    expect(wordsOf(scene, "li")).toEqual(["High tide", "Low tide", "Checked", "Still open"]);
    expect(wordsOf(scene, "td")).toEqual(["Bay", "3 m"]);
  });

  it("keeps the number a list starts with, and leaves room for long ones", () => {
    shown("98. a", "99. b", "100. c").expect(tag("ol")).toHaveAttribute("start", "98").expect(tag("ol")).toHaveStyle({ "--digits": "3" });
  });

  it("names the language of code, or the file it is from, and can copy it", () => {
    const code = (fence: string) => shown(`\`\`\`${fence}`, "const a = 1;", "```").expect(tag("pre")).toHaveText("const a = 1;");
    code("ts").expect(attr("data-code-title")).toHaveText("ts");
    code("ts title=\"src/tides.ts\"").expect(attr("data-code-title")).toHaveText("src/tides.ts");
    code("").expect(attr("data-code-title")).toHaveText("text");
    expect(Locator.all(code("ts").root, attr("data-code-block"))).toHaveLength(1);
  });

  it("draws every block of code of every text in a view, also when they say the same", () => {
    const twoBlocks = "```sh\npnpm test\n```\n\nand again\n\n```sh\npnpm test\n```";
    HtmlScene.start(Page, { said: [twoBlocks, twoBlocks] }).expect(attr("data-code-block")).toHaveCount(4);
  });

  it("shows a block of code that is still being written", () => {
    shown("Try this:", "", "```sh", "pnpm te").expect(tag("pre")).toHaveText("pnpm te");
  });
});

describe("what an agent wrote does nothing by itself", () => {
  it("opens only the web and mail, each in a tab of its own", () => {
    const scene = shown("[docs](https://example.com/a) [plain](http://example.com) [mail](mailto:a@example.com) https://example.com/bare");
    expect(scene.all(tag("a")).map(({ attrs }) => [attrs?.["href"], attrs?.["target"], attrs?.["rel"]])).toEqual(
      ["https://example.com/a", "http://example.com", "mailto:a@example.com", "https://example.com/bare"].map((url) => [url, "_blank", "noreferrer noopener"]),
    );
  });

  it("shows every other address as the words it stands under", () => {
    for (const url of ["notes/plan.md", "/v1/runs", "#top", "tel:123", "javascript:alert(1)", "data:text/html,x", "file:///etc/hosts", "//example.com"]) {
      shown(`Read [the plan](${url}).`).expect(tag("a")).toBeAbsent().expect(tag("p")).toHaveText(/the plan/);
    }
  });

  it("loads no picture, and offers the address of one", () => {
    shown("![A chart](https://example.com/c.png)").expect(tag("img")).toBeAbsent().expect(role("link", { name: "A chart" })).toHaveAttribute("href", "https://example.com/c.png");
    shown("![](https://example.com/c.png)").expect(role("link", { name: "https://example.com/c.png" })).toExist();
    shown("See ![A chart](out/c.png).").expect(tag("img")).toBeAbsent().expect(tag("a")).toBeAbsent().expect(tag("p")).toHaveText("See A chart.");
  });

  it("shows HTML as text", () => {
    const scene = shown("<script>alert(1)</script>", "", "<img src=x onerror=alert(1)>", "", "a <b onclick=\"alert(1)\">word</b><br>");
    for (const name of ["script", "img", "b", "br"]) scene.expect(tag(name)).toBeAbsent();
    scene.expect(text("<script>alert(1)</script>")).toExist();
  });
});

it("is built again only when the text changes", () => {
  shown("One").props({ said: ["One"] }).expectLazyReused();
});
