import { describe, it } from "vitest";
import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { reviewProps, type TestReview } from "../testing";
import { Decision } from "./decision";
import { ReviewEvents } from "./page";

const { Approved, Noted, Rejected, SentBack, Skipped } = ReviewEvents;
const button = (name: string | RegExp) => HtmlLocator.role("button", { name });
const note = HtmlLocator.role("textbox", { name: "Note" });
const step = HtmlLocator.role("combobox", { name: "Goes back to" });
const problem = HtmlLocator.role("alert");
const unchanged = Locator.text("This run ended without passing. Your verdict is kept, but does not change that.");

const waits: TestReview = { review: { steps: ["script", "film"], sendsBackTo: "film" } };
const ended: TestReview = { run: { status: "passed", ended: true }, review: null };
const underWay: TestReview = { run: { status: "running" }, review: null };
const open = (over: TestReview, data?: (typeof Decision.props.Type)["data"]) => HtmlScene.start(Decision, { ...reviewProps(over), ...(data ? { data } : {}) });
const press = (key: string, more: object = {}) => ["keydown", { key, ...more }] as const;

describe("the reviewer's answer", () => {
  it("approves, sends back or rejects a run that waits for its review", () => {
    open(waits).click(button(/^Approve/)).emitted(Approved({}));
    open(waits).fireDocument(...press("g")).emitted(Approved({}));
    open(waits).click(button(/^Reject/)).emitted(Rejected({}));
    open(waits).fireDocument(...press("b")).emitted(Rejected({}));
    open(waits).type(note, "Too loud").click(button(/^Send back/)).emitted(SentBack({ to: "film", note: "Too loud" }));
    open(waits).type(note, "Too loud").fireDocument(...press("r")).emitted(SentBack({ to: "film", note: "Too loud" }));
    open(waits).fireDocument(...press("n")).emitted(Skipped());
  });

  it("goes back to the step that was chosen, and offers no way back when there is none", () => {
    open(waits).change(step, "script").type(note, "New ending").click(button(/^Send back/)).emitted(SentBack({ to: "script", note: "New ending" }));
    open({ review: { steps: [], sendsBackTo: null } }).expect(button(/^Send back/)).toBeAbsent().expect(step).toBeAbsent().fireDocument(...press("r")).expectIgnored();
  });

  it("goes where the page says once it no longer offers the step that was chosen", () => {
    const onlyFilm = reviewProps({ review: { steps: ["film"], sendsBackTo: "film" } });
    const scene = open(waits).change(step, "script").type(note, "Again").props(onlyFilm).expect(step).toHaveValue("film");
    scene.click(button(/^Send back/)).emitted(SentBack({ to: "film", note: "Again" }));
    // The choice still stands where it can be made.
    scene.props(reviewProps(waits)).expect(step).toHaveValue("script");
  });

  it("carries the tags, the note and the page's own fields", () => {
    const tags = { settings: { quickTags: ["great hook", "slow"] }, ...waits };
    open(tags, { likeness: 4 })
      .click(button("great hook")).click(button("slow")).click(button("great hook"))
      .expect(button("slow")).toHaveAttribute("aria-pressed", "true")
      .expect(button("great hook")).toHaveAttribute("aria-pressed", "false")
      .type(note, "  Nearly there ")
      .click(button(/^Approve/))
      .emitted(Approved({ note: "Nearly there", tags: ["slow"], data: { likeness: 4 } }));
  });

  it("sends a run back only with something to change", () => {
    const nothing = { likeness: null, faults: [], more: { said: "", sure: false } };
    open(waits, nothing).expect(problem).toBeAbsent().click(button(/^Send back/)).expect(problem).toHaveText(/what should change/);
    open(waits, { faults: ["hands"] }).click(button(/^Send back/)).emitted(SentBack({ to: "film", data: { faults: ["hands"] } }));
    open({ ...waits, settings: { quickTags: ["slow"] } }).click(button("slow")).click(button(/^Send back/)).emitted(SentBack({ to: "film", tags: ["slow"] }));
    // The reviewer is put in the note, and the reason goes away once there is something to send.
    open(waits).click(button(/^Send back/)).resolve(HtmlCommand.Focus, { found: true }).type(note, "Shorter").expect(problem).toBeAbsent();
  });

  it("approves or rejects what a finished run made, which can't be sent back any more", () => {
    open(ended).expect(button(/^Send back/)).toBeAbsent().expect(unchanged).toBeAbsent().click(button(/^Approve/)).emitted(Approved({}));
    open(ended).fireDocument(...press("b")).emitted(Rejected({}));
  });

  it("says that a verdict does not make a failed run pass", () => {
    open({ run: { status: "failed", ended: true }, review: null }).expect(unchanged).toExist().click(button(/^Approve/)).emitted(Approved({}));
  });

  it("takes only a note while the run is under way", () => {
    open(underWay)
      .expect(Locator.text("can't be judged yet")).toExist()
      .expect(button(/^(Approve|Reject)/)).toBeAbsent()
      .fireDocument(...press("g")).expectIgnored()
      .expect(button("Save without deciding")).toBeDisabled()
      .type(note, "Watch the hands").click(button("Save without deciding")).emitted(Noted({ note: "Watch the hands" }));
  });

  it("does nothing more while an answer is on its way, nor for a key typed in the note", () => {
    open({ ...waits, sending: true }).expect(button(/^Approve/)).toBeDisabled().fireDocument(...press("g")).expectIgnored().fireDocument(...press("n")).expectIgnored();
    open(waits).fireDocument(...press("g", { editable: true })).expectIgnored();
    open(waits).fireDocument(...press("g", { repeat: true })).expectIgnored();
  });
});
