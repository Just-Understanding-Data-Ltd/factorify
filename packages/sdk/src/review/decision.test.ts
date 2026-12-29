import { describe, expect, it } from "vitest";
import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { reviewProps, type TestReview } from "../testing";
import { Decision } from "./decision";
import { ReviewEvents } from "./page";

const { Approved, Attached, Detached, Noted, Rejected, SentBack, Skipped } = ReviewEvents;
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
/** The page was told nothing. */
const nothingSaid = ({ emitted }: { readonly emitted: ReadonlyArray<object> }) => expect(emitted).toEqual([]);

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

describe("pictures and films with an answer", () => {
  const files = HtmlLocator.label("Attach images or videos");
  const zone = Locator.attr("data-decision");
  const dropHere = Locator.text("Drop images or videos to attach them");
  const picture = new File(["hands"], "hands.png", { type: "image/png" });
  const film = new File(["cut"], "cut.webm", { type: "video/webm" });
  const words = new File(["notes"], "notes.txt", { type: "text/plain" });
  const hands = { artifactId: "art_1", name: "hands.png", mimeType: "image/png", url: "/v1/artifacts/run_1/hands.png", bytes: 2048, sha256: "sha-1" };
  const cut = { artifactId: "art_2", name: "cut.webm", mimeType: "video/webm", url: "/v1/artifacts/run_1/cut.webm", bytes: 4096, sha256: "sha-2" };
  const attachments = [hands, cut];

  it("are handed on to be uploaded as they are picked or dropped", () => {
    open(waits).expect(files).toHaveAttributes({ type: "file", multiple: "", accept: "image/png,image/jpeg,image/webp,video/mp4,video/webm" })
      .change(files, { files: [picture, film] }).emitted(Attached({ files: [picture, film] }));
    open(waits).fire(zone, "dragenter").expect(dropHere).toExist().fire(zone, "dragleave").expect(dropHere).toBeAbsent()
      .fire(zone, "dragenter").drop(zone, { files: [picture] }).emitted(Attached({ files: [picture] })).expect(dropHere).toBeAbsent();
  });

  it("leave out what is no picture or film, and what is more than an answer takes", () => {
    open(waits).change(files, { files: [words] }).expect(problem).toHaveText(/^One file was left out\. An answer takes up to 20 pictures/);
    open(waits).change(files, { files: [words, picture, words] }).emitted(Attached({ files: [picture] })).expect(problem).toHaveText(/^2 files were left out/);
    const nearlyFull = Array.from({ length: 19 }, (_, at) => ({ ...hands, artifactId: `art_${at}` }));
    open({ ...waits, attachments: nearlyFull }).change(files, { files: [picture, film] }).emitted(Attached({ files: [picture] })).expect(problem).toHaveText(/^One file was left out/);
    // The next ones that all fit take the reason away.
    open(waits).change(files, { files: [words] }).change(files, { files: [picture] }).emitted(Attached({ files: [picture] })).expect(problem).toBeAbsent();
  });

  it("are shown small, each a link to the whole of it, and can be taken off again", () => {
    open({ ...waits, attachments })
      .expect(HtmlLocator.role("img", { name: "hands.png" })).toHaveAttribute("src", "/v1/artifacts/run_1/hands.png")
      .expect(Locator.tag("video")).toHaveAttributes({ src: "/v1/artifacts/run_1/cut.webm", "aria-label": "cut.webm" })
      .expect(Locator.tag("a")).toHaveCount(2)
      .click(button("Remove cut.webm")).emitted(Detached({ artifactId: "art_2" }));
    open(waits).expect(HtmlLocator.role("list", { name: "Attached" })).toBeAbsent();
  });

  it("go with every answer", () => {
    const answers = () => open({ ...waits, attachments });
    answers().click(button(/^Approve/)).emitted(Approved({ attachments }));
    answers().fireDocument(...press("b")).emitted(Rejected({ attachments }));
    answers().type(note, "Like this").click(button("Save without deciding")).emitted(Noted({ note: "Like this", attachments }));
    open(waits).click(button(/^Approve/)).emitted(Approved({}));
  });

  it("say what should change, without a word", () => {
    open({ ...waits, attachments: [hands] }).expect(button("Save without deciding")).toBeDisabled(false)
      .click(button(/^Send back/)).emitted(SentBack({ to: "film", attachments: [hands] }));
    open({ ...underWay, attachments: [hands] }).click(button("Save without deciding")).emitted(Noted({ attachments: [hands] }));
    // What was asked for goes away once a picture says it.
    open(waits).click(button(/^Send back/)).resolve(HtmlCommand.Focus, { found: true }).expect(problem).toHaveText(/with a picture/)
      .change(files, { files: [picture] }).emitted(Attached({ files: [picture] })).expect(problem).toBeAbsent();
  });

  it("are waited for: nothing is decided, attached or noted while they are uploaded", () => {
    const uploading = open({ ...waits, attaching: true, attachments: [hands] });
    for (const name of [/^Approve/, /^Send back/, /^Reject/, "Save without deciding"]) uploading.expect(button(name)).toBeDisabled();
    uploading.expect(button(/^Approve/)).toHaveAttribute("title", "Wait until the files are uploaded").expect(files).toBeDisabled().expect(Locator.text("Uploading...")).toExist();
    for (const key of ["g", "r", "b"]) uploading.fireDocument(...press(key)).expectIgnored();
    // Going on to the next run is still possible.
    uploading.fireDocument(...press("n")).emitted(Skipped());
    open({ ...waits, attaching: true }).drop(zone, { files: [picture] }).check(nothingSaid);
    open({ ...waits, sending: true, attachments: [hands] }).expect(files).toBeDisabled().expect(button("Remove hands.png")).toBeAbsent();
  });
});

describe("what a page does for the reviewer", () => {
  const asked = (over: object) => ({ ...reviewProps(waits), asked: { turn: 1, ...over } });

  it("is the note it writes and the step it picks, which the reviewer can still change", () => {
    HtmlScene.start(Decision, asked({ note: "Frame 3 is dark", to: "script" })).expect(note).toHaveValue("Frame 3 is dark").expect(step).toHaveValue("script")
      .click(button(/^Send back/)).emitted(SentBack({ to: "script", note: "Frame 3 is dark" }));
    open(waits).type(note, "Mine").change(step, "script")
      .props(asked({ note: "Frame 3 is dark" })).expect(note).toHaveValue("Frame 3 is dark").expect(step).toHaveValue("script")
      .props({ ...reviewProps(waits), asked: { turn: 2, to: "film" } }).expect(note).toHaveValue("Frame 3 is dark").expect(step).toHaveValue("film")
      .type(note, "Mine again").change(step, "script")
      // The same once more changes nothing: only a later turn is done.
      .props({ ...reviewProps(waits), asked: { turn: 2, to: "film" } }).expect(note).toHaveValue("Mine again").expect(step).toHaveValue("script");
    // A step the review does not offer is not gone back to.
    open(waits).props(asked({ to: "elsewhere" })).expect(step).toHaveValue("film");
  });

  it("is a key of the verdict, pressed where the reviewer was", () => {
    open(waits).props(asked({ key: "g" })).emitted(Approved({}));
    open(waits).type(note, "Too loud").props(asked({ key: "r" })).emitted(SentBack({ to: "film", note: "Too loud" }));
    open(waits).props(asked({ key: "n" })).emitted(Skipped());
    // Only what the reviewer could press now.
    open(waits).props(asked({ key: "x" })).check(nothingSaid);
    open(underWay).props({ ...reviewProps(underWay), asked: { turn: 1, key: "g" } }).check(nothingSaid);
    open(waits).props({ ...asked({ key: "g" }), sending: true }).check(nothingSaid);
    open(waits).props({ ...asked({ key: "g" }), attaching: true }).check(nothingSaid);
  });
});
