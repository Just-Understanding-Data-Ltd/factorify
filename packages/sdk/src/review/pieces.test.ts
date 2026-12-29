import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import type { Annotation, ReviewFile } from "../protocol";
import { reviewProps } from "../testing";
import { Score, Ticks, toggled } from "./controls";
import { Media, mediaTime, MediaTime, playMedia, PlayMedia } from "./media";
import { Earlier, savedFields, Scores, Steps, stepValue, Value } from "./values";

const button = (name: string | RegExp) => HtmlLocator.role("button", { name });
const file = (name: string, mimeType: string, more: Partial<ReviewFile> = {}): ReviewFile => ({
  name, url: `/files/${name}`, mimeType, bytes: 2_500_000, step: null, width: null, height: null, seconds: null, ...more,
});
const film = file("cut.mp4", "video/mp4", { width: 1080, height: 1920, seconds: 24.53 });

const Message = UiSchema.TaggedEnum({
  PickedLikeness: { score: Schema.NullOr(Schema.Number) },
  ToggledFault: { fault: Schema.String },
  PressedMark: {},
  Marked: { seconds: Schema.Number },
  PressedMarkAt: { seconds: Schema.Number },
});

/** A page with one of each thing to press. */
const Page = Html.component({
  name: "Page",
  model: Schema.Struct({ likeness: Schema.NullOr(Schema.Number), faults: Schema.Array(Schema.String), marks: Schema.Array(Schema.Number) }),
  message: Message,
}).make({
  init: () => ({ likeness: null, faults: ["hands"], marks: [] }),
  update: {
    PickedLikeness: ($, { score }) => $.evolve({ likeness: score }),
    ToggledFault: ($, { fault }) => $.evolve({ faults: (faults) => toggled(faults, fault) }),
    PressedMark: ($) => $.run(mediaTime(film, (seconds) => Message.Marked({ seconds }))),
    Marked: ($, { seconds }) => $.evolve({ marks: (marks) => [...marks, seconds] }),
    PressedMarkAt: ($, { seconds }) => $.run(playMedia(film, seconds)),
  },
  view: (h, model) =>
    h.div(
      Media(h, { files: [film, file("voice.mp3", "audio/mpeg"), file("still.png", "image/png"), file("notes.pdf", "application/pdf")], autoPlay: true }),
      Score(h, { label: "Likeness", of: 5, score: model.likeness, onPick: (score) => Message.PickedLikeness({ score }) }),
      Ticks(h, { label: "Faults", of: ["hands", "lips"], ticked: model.faults, onToggle: (fault) => Message.ToggledFault({ fault }) }),
      h.button.on("click", Message.PressedMark()).children("Mark this moment"),
      model.marks.map((seconds) => h.button.key(`${seconds}`).on("click", Message.PressedMarkAt({ seconds })).children(`At ${seconds}`)),
    ),
});

describe("what a reviewer presses", () => {
  it("scores from 1, and takes a score back", () => {
    HtmlScene.start(Page, {})
      .click(button("4"))
      .expect(button("4")).toHaveAttribute("aria-pressed", "true")
      .expect(button("5")).toHaveAttribute("aria-pressed", "false")
      .click(button("4"))
      .expect(button("4")).toHaveAttribute("aria-pressed", "false");
  });

  it("ticks and unticks one of several", () => {
    HtmlScene.start(Page, {})
      .expect(button("hands")).toHaveAttribute("aria-pressed", "true")
      .click(button("lips")).click(button("hands"))
      .expect(button("lips")).toHaveAttribute("aria-pressed", "true")
      .expect(button("hands")).toHaveAttribute("aria-pressed", "false");
  });
});

describe("a run's media", () => {
  it("plays films and sounds, shows pictures, and links to every file", () => {
    HtmlScene.start(Page, {})
      .expect(Locator.tag("video")).toHaveAttributes({ src: "/files/cut.mp4", controls: "", autoplay: "" })
      .expect(Locator.tag("audio")).toHaveAttributes({ src: "/files/voice.mp3", controls: "", autoplay: false })
      .expect(Locator.tag("img")).toHaveAttributes({ src: "/files/still.png", alt: "still.png" })
      .expect(HtmlLocator.role("link", { name: "notes.pdf" })).toHaveAttribute("href", "/files/notes.pdf")
      .expect(Locator.text("1080 x 1920, 24.5 s, 2.5 MB")).toExist();
  });

  it("marks where the film is, and goes back there", () => {
    HtmlScene.start(Page, {})
      .click(button("Mark this moment")).resolve(MediaTime, 12.4)
      .click(button("At 12.4")).expectExact(PlayMedia.make({ file: "cut.mp4", from: 12.4 }));
  });
});

const NoMessage = UiSchema.TaggedEnum({ Nothing: {} });
type NoMessage = typeof NoMessage.Type;
/** What a view function draws. */
const drawn = (view: (h: Html.H<NoMessage>) => View.Input<NoMessage>) =>
  HtmlScene.start(Html.component({ name: "Drawn", model: Schema.Struct({}), message: NoMessage }).make({ init: () => ({}), update: ($) => $.model, view: (h) => h.div(view(h)) }), {}).root;

describe("a preview of a run's media", () => {
  it("loads no more of a film than it takes to show what it is, and says of a file only what cannot be seen", () => {
    const preview = drawn((h) => Media(h, { files: [film, file("voice.mp3", "audio/mpeg"), file("notes.pdf", "application/pdf")], preview: true }));
    for (const kind of ["video", "audio"]) expect(Locator.get(preview, Locator.tag(kind)).attrs).toMatchObject({ controls: "", preload: "metadata" });
    expect(Locator.textOf(preview)).toBe("notes.pdf 2.5 MB");
  });

  it("has the shape of the film before that is there, also where it is too wide for the page", () => {
    const shape = (width: number | null, height: number | null) => Locator.get(drawn((h) => Media(h, { files: [{ ...film, width, height }], preview: true })), Locator.tag("video")).attrs?.["style"];
    expect(shape(1600, 900)).toMatch(/aspect-ratio: ?1600 \/ 900.*width: ?24\.8\d+rem/);
    expect(shape(null, null)).toMatch(/^height: ?14rem;?$/);
  });
});

describe("a value to read", () => {
  const show = (value: Schema.Json, files: ReadonlyArray<ReviewFile> = []) => drawn((h) => Value(h, value, files));

  it("reads as text, lists and names", () => {
    expect(Locator.textOf(show({ topic: "tea", lines: ["Hi", "Bye"], still: null, tags: [], deep: { sure: true, n: 2 } }))).toMatch(/topictea.*linesHiBye.*still-.*tagsnone.*deep.*suretrue.*n2/);
  });

  const uri = "file:///media/run_1/attempt-1/cut.mp4";

  it("links to a file the run published, however the workflow names it", () => {
    for (const cut of [{ uri, sha256: "0", mimeType: "video/mp4", bytes: 1 }, uri]) {
      expect(Locator.all(show({ film: cut }, [film]), HtmlLocator.role("link", { name: "cut.mp4" }))).toHaveLength(1);
    }
  });

  // Where a file lies on some machine means nothing to a reviewer, and is nobody's business.
  it("names any other file with its size, and never where it is kept", () => {
    expect(Locator.textOf(show({ film: { uri, sha256: "0", mimeType: "video/mp4", bytes: 2_500_000 } }))).toBe("filmcut.mp4 2.5 MB");
    expect(Locator.textOf(show({ film: uri }))).toBe("filmcut.mp4");
    expect(Locator.textOf(show("https://example.com/cut.mp4"))).toBe("https://example.com/cut.mp4");
  });
});

const said = (verdict: Annotation["verdict"], more: Partial<Annotation> = {}): Annotation => ({
  id: "ann_1", runId: "run_1", runTitle: "A run", factoryId: "factory", verdict, reviewer: "ann", note: null, tags: [], review: null, comparison: null, data: {}, attachments: [], judgePassed: null, createdAt: "2026-01-01T00:00:00.000Z", ...more,
});
const step = { kind: "step", error: null, score: null, blockers: null, criteria: [] } as const;

describe("what is known of a run", () => {
  it("is each score with its criteria, what each step made, and what was said before", () => {
    const criteria = [{ id: "hands", score: 40, passed: false, evidence: "Six fingers" }, { id: "sound", score: 90, passed: true, evidence: "" }];
    const steps = [
      { ...step, name: "script", value: { lines: ["Hi"] } },
      { ...step, name: "check", kind: "eval" as const, value: {}, score: 60, blockers: 1, criteria },
      { ...step, name: "film", value: null, error: { signature: "gpu", message: "Out of memory" } },
    ];
    expect(Locator.textOf(drawn((h) => Scores(h, steps)))).toMatch(/check: 60\/100, 1 must be fixed.*hands: 40 \(not passed\)\. Six fingers.*sound: 90/);
    expect(Locator.textOf(drawn((h) => Steps(h, { steps, files: [] })))).toMatch(/script.*linesHi.*film \(failed\).*Out of memory/);
    expect(Locator.textOf(drawn((h) => Earlier(h, [said("rewind", { note: "Louder", tags: ["slow"], data: { likeness: 2 } })])))).toMatch(/Sent back by ann.*Louder.*slow.*likeness2/);
  });

  it("leaves out the fields that nobody filled in", () => {
    const data = { likeness: 2, lips: null, faults: [], note: "", sure: false, moments: [{ at: 0 }] };
    expect(Locator.textOf(drawn((h) => Earlier(h, [said("bad", { data })])))).toMatch(/Rejected by ann.*likeness2moments.*at0$/);
    expect(Locator.textOf(drawn((h) => Earlier(h, [said("good", { data: { lips: null } })])))).not.toContain("lips");
  });

  it("shows the pictures and films that went with what was said, which nobody can take off any more", () => {
    const attachments = [
      { artifactId: "art_1", name: "hands.png", mimeType: "image/png", url: "/v1/artifacts/run_1/hands.png", bytes: 2048, sha256: "a" },
      { artifactId: "art_2", name: "cut.mp4", mimeType: "video/mp4", url: "/v1/artifacts/run_1/cut.mp4", bytes: 4096, sha256: "b" },
    ];
    const earlier = drawn((h) => Earlier(h, [said("rewind", { note: "Like this", attachments }), said("good")]));
    expect(Locator.all(earlier, HtmlLocator.role("list", { name: "Attached" }))).toHaveLength(1);
    expect(Locator.get(earlier, HtmlLocator.role("img", { name: "hands.png" })).attrs).toMatchObject({ src: "/v1/artifacts/run_1/hands.png" });
    expect(Locator.get(earlier, Locator.tag("video")).attrs).toMatchObject({ src: "/v1/artifacts/run_1/cut.mp4", "aria-label": "cut.mp4" });
    expect(Locator.all(earlier, Locator.tag("a")).map(({ attrs }) => attrs?.href)).toEqual(["/v1/artifacts/run_1/hands.png", "/v1/artifacts/run_1/cut.mp4"]);
    expect(Locator.all(earlier, button(/^Remove/))).toEqual([]);
  });

  it("is nothing where there is nothing", () => {
    expect(Locator.textOf(drawn((h) => [Scores(h, [{ ...step, name: "script", value: 1 }]), Steps(h, { steps: [], files: [] }), Earlier(h, [])]))).toBe("");
  });

  it("can be read with a schema", () => {
    const steps = [{ ...step, name: "script", value: { lines: ["Hi"] } }];
    const Script = Schema.Struct({ lines: Schema.Array(Schema.String) });
    expect(stepValue({ steps }, "script", Script)).toEqual({ lines: ["Hi"] });
    expect(stepValue({ steps }, "script", Schema.String)).toBeNull();
    expect(stepValue({ steps }, "film", Script)).toBeNull();
  });
});

describe("the fields a page carries on with", () => {
  const Fields = Schema.Struct({ likeness: Schema.Number });

  it("are those saved without deciding, until an answer is given", () => {
    const saved = said("note", { data: { likeness: 3 } });
    expect(savedFields(reviewProps({ annotations: [saved, said("rewind", { data: { likeness: 1 } })] }), Fields)).toEqual({ likeness: 3 });
    expect(savedFields(reviewProps({ annotations: [said("rewind", { data: { likeness: 1 } }), saved] }), Fields)).toBeNull();
    expect(savedFields(reviewProps({ annotations: [said("note", { data: { likeness: "high" } })] }), Fields)).toBeNull();
    expect(savedFields(reviewProps(), Fields)).toBeNull();
  });
});
