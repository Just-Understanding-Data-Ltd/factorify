import { describe, it } from "vitest";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { compareProps, type TestComparison } from "../testing";
import { CompareEvents, Preference, StandardComparison } from "./compare";

const { Answered, Skipped } = CompareEvents;
const button = (name: string | RegExp) => HtmlLocator.role("button", { name });
const note = (side: string) => HtmlLocator.role("textbox", { name: `Note on ${side}` });
const tag = (side: string, name: string) => Locator.inside(HtmlLocator.role("group", { name: `Tags for ${side}` }), button(name));
const press = (key: string, more: object = {}) => ["keydown", { key, ...more }] as const;

describe("which of two is better", () => {
  const open = (over: TestComparison = {}, data?: (typeof Preference.props.Type)["data"]) => HtmlScene.start(Preference, { ...compareProps(over), ...(data ? { data } : {}) });

  it("is the one that was pressed, or neither", () => {
    open().click(button(/^A/)).emitted(Answered({ better: "a" }));
    open().fireDocument(...press("b")).emitted(Answered({ better: "b" }));
    open().click(button(/^No difference/)).emitted(Answered({ better: "same" }));
    open().fireDocument(...press("s")).emitted(Answered({ better: "same" }));
    open().fireDocument(...press("n")).emitted(Skipped());
  });

  it("goes with what was said of each, and with the page's own fields", () => {
    open({ settings: { quickTags: ["great hook", "slow"] } }, { a: { likeness: 4 }, b: { likeness: 2 } })
      .click(tag("A", "great hook")).click(tag("B", "slow")).type(note("B"), " The hands are odd ")
      .click(button(/^A/))
      .emitted(Answered({ better: "a", a: { tags: ["great hook"], data: { likeness: 4 } }, b: { note: "The hands are odd", tags: ["slow"], data: { likeness: 2 } } }));
  });

  it("is answered once, and not by a key typed in a note", () => {
    open({ sending: true }).expect(button(/^A/)).toBeDisabled().fireDocument(...press("a")).expectIgnored().fireDocument(...press("n")).expectIgnored();
    open().fireDocument(...press("a", { editable: true })).expectIgnored();
    open().fireDocument(...press("a", { repeat: true })).expectIgnored();
  });
});

describe("the page two results are compared on", () => {
  const film = (name: string) => ({ name, url: `/v1/comparisons/cmp_1/files/${name}`, mimeType: "video/mp4" });
  const side = (name: string) => HtmlLocator.role("region", { name });
  const open = (over: TestComparison) => HtmlScene.start(StandardComparison, compareProps(over));

  it("shows both next to each other, and what both were asked for", () => {
    open({ a: { show: "The tide is out." }, b: { show: "The sea has left." }, input: { topic: "tides" } })
      .expect(side("A")).toHaveText(/The tide is out\./)
      .expect(side("B")).toHaveText(/The sea has left\./)
      .expect(Locator.text("Both were asked for")).toExist()
      .expect(Locator.text("tides")).toExist();
  });

  it("leaves out what neither has", () => {
    open({ a: { files: [film("A")] }, b: { files: [film("B")] } }).expect(Locator.text("Both were asked for")).toBeAbsent().expect(side("A")).toHaveText(/^AA$/);
  });

  it("plays nothing by itself, which would choose for the reviewer", () => {
    open({ a: { files: [film("A")] }, b: { files: [film("B")] }, settings: { autoPlay: true } }).expect(Locator.attr("src", film("A").url)).toHaveAttributes({ controls: "", autoplay: false });
  });

  it("answers with what the reviewer found", () => {
    const answered = Answered({ better: "b", b: { note: "Better hook" } });
    open({}).childEmit(Preference, answered).emitted(answered);
  });
});
