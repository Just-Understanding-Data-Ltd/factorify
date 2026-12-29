import { Effect, Layer, type Schema } from "effect";
import { describe, expect, it } from "vitest";
import { HtmlLocator, HtmlPlay, HtmlScene, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import type { ReviewFile } from "../protocol";
import { reviewProps, type TestReview } from "../testing";
import { Decision } from "./decision";
import { ReviewEvents } from "./page";
import { StandardReview } from "./standard";
import { SurfaceBridge } from "./surface";

const open = (over: TestReview) => HtmlScene.start(StandardReview, reviewProps(over));
const section = (title: string) => Locator.make(title, (root) => Locator.all(root, Locator.tag("section")).filter((one) => Locator.textOf(one).startsWith(title)));
const step = { kind: "step", error: null, score: null, blockers: null, criteria: [] } as const;
const film: ReviewFile = { name: "cut.mp4", url: "/files/cut.mp4", mimeType: "video/mp4", bytes: 10, step: "cut", width: null, height: null, seconds: null };

describe("the page of a factory that has none of its own", () => {
  it("shows what the review asks to look at, and what the run was asked for", () => {
    open({ run: { input: { topic: "tea" } }, show: "The draft", steps: [{ ...step, name: "draft", value: "The draft" }] })
      .expect(section("To review")).toHaveText(/The draft/)
      .expect(section("Asked for")).toHaveText(/topictea/)
      .expect(section("Other files")).toBeAbsent();
  });

  it("shows the film, and the other files as links", () => {
    open({ main: [film], files: [{ ...film, name: "voice.mp3", url: "/files/voice.mp3", mimeType: "audio/mpeg" }, film], settings: { autoPlay: false } })
      .expect(Locator.tag("video")).toHaveAttributes({ src: "/files/cut.mp4", autoplay: false })
      .expect(section("To review")).toBeAbsent()
      .expect(HtmlLocator.role("link", { name: "voice.mp3" })).toExist();
  });

  // The run's film once played over a text that was to be judged.
  it("has what the review asks about first, and starts the run's film only when it is that", () => {
    const page = (show: Schema.Json) => open({ main: [film], files: [film], show, settings: { autoPlay: true } });
    const order = (show: Schema.Json) => Locator.elements(page(show).root).flatMap((node) => (node.tag === "video" ? ["film"] : node.tag === "h2" && Locator.textOf(node) === "To review" ? ["text"] : []));
    const cut = { uri: "file:///media/run_1/attempt-1/cut.mp4", sha256: "0", mimeType: "video/mp4", bytes: 10 };
    for (const asked of [cut, { ask: "Too quick?", film: cut }]) {
      page(asked).expect(Locator.tag("video")).toHaveAttributes({ autoplay: "" });
      expect(order(asked)).toEqual(["film", "text"]);
    }
    for (const asked of ["The draft", { ask: "Too quick?" }]) {
      page(asked).expect(Locator.tag("video")).toHaveAttributes({ autoplay: false });
      expect(order(asked)).toEqual(["text", "film"]);
    }
  });

  it("shows what the last step made when there is nothing else to see", () => {
    const steps = [{ ...step, name: "draft", value: "v2" }, { ...step, name: "check", kind: "eval" as const, value: { score: 1 }, score: 1 }, { ...step, name: "extra", value: null, error: { signature: "x", message: "No" } }];
    open({ steps }).expect(section("To review")).toHaveText(/v2/);
  });

  it("answers with what the reviewer decided", () => {
    const approved = ReviewEvents.Approved({ tags: ["great"] });
    open({}).childEmit(Decision, approved).emitted(approved);
  });
});

describe("a review with a surface of its own", () => {
  const surface = { html: "<h1>Is it warm?</h1>", css: "h1 { animation: rise 1s }" };
  const hands = { artifactId: "art_1", name: "hands.png", mimeType: "image/png", url: "/v1/artifacts/run_1/hands.png", bytes: 10, sha256: "sha" };
  const waits = { surface, show: { ask: "Warm?" }, main: [film], files: [film], review: { steps: ["script", "film"], sendsBackTo: "film" } } as const;
  const frame = Locator.tag("iframe");
  const note = HtmlLocator.role("textbox", { name: "Note" });
  const goesBackTo = HtmlLocator.role("combobox", { name: "Goes back to" });
  const button = (name: RegExp) => HtmlLocator.role("button", { name });
  const mounted = (over: TestReview) => HtmlPlay.make(StandardReview, reviewProps(over));
  type Play = Effect.Success<ReturnType<typeof mounted>>;
  /** The page as it runs, with the verdict beside the surface. */
  const play = (over: TestReview, use: (page: Play) => ReturnType<Play["click"]>) =>
    mounted(over).pipe(Effect.flatMap(use), Effect.scoped, Effect.provide(TestHtmlHost.layer().pipe(Layer.provideMerge(TestHost.layer()))), Effect.runPromise);

  it("draws the surface where the run's media would be, with the verdict beside it as ever", async () => {
    await play({ ...waits, attachments: [hands] }, (page) =>
      Effect.gen(function* () {
        yield* page.expect(frame).toHaveAttributes({ sandbox: "allow-scripts", srcdoc: /<h1>Is it warm\?<\/h1>/ });
        yield* page.expect(Locator.tag("video")).toBeAbsent();
        yield* page.expect(section("To review")).toBeAbsent();
        // The film it stands in place of is still within reach.
        yield* page.expect(section("Other files")).toHaveText(/cut\.mp4/);
        yield* page.expect(section("Asked for")).toExist();
        yield* page.expect(section("Your verdict")).toHaveText(/Approve.*Send back.*Reject/);
        yield* page.expect(HtmlLocator.role("img", { name: "hands.png" })).toExist();
      }),
    );
    await play({ main: [film], files: [film] }, (page) => Effect.andThen(page.expect(frame).toBeAbsent(), page.expect(Locator.tag("video")).toExist()));
  });

  it("waits for a surface that is a file of the run, and shows nothing of it meanwhile", () =>
    play({ ...waits, surface: { file: "board.html" } }, (page) =>
      Effect.gen(function* () {
        yield* page.expect(frame).toBeAbsent();
        yield* page.expect(Locator.attr("aria-busy", "true")).toHaveText("Loading board.html");
        yield* page.expect(section("Your verdict")).toExist();
      }),
    ));

  it("tells the surface about the run, what is shown, its files and what the reviewer attached", () =>
    play({ ...waits, attachments: [hands] }, (page) => {
      const { run, review } = reviewProps(waits);
      return page.expectMount(SurfaceBridge({ run, review, show: { ask: "Warm?" }, files: [film], attachments: [hands] }));
    }));

  it("sends the run back with the note the surface wrote, the step it picked and the fields it set", () =>
    play(waits, (page) =>
      Effect.gen(function* () {
        yield* page.mounted(SurfaceBridge, { type: "setData", data: { flagged: [1], sure: false } });
        yield* page.mounted(SurfaceBridge, { type: "setData", data: { sure: true } });
        yield* page.mounted(SurfaceBridge, { type: "setNote", note: "Scene 2 is too dark" });
        yield* page.mounted(SurfaceBridge, { type: "pickStep", step: "script" });
        yield* page.expect(note).toHaveValue("Scene 2 is too dark");
        yield* page.expect(goesBackTo).toHaveValue("script");
        // The reviewer still has the last word on both.
        yield* page.type(note, "Scene 2 is too dark, and too long");
        yield* page.click(button(/^Send back/));
        expect(page.root.emitted).toEqual([ReviewEvents.SentBack({ to: "script", note: "Scene 2 is too dark, and too long", data: { flagged: [1], sure: true } })]);
      }),
    ));

  it("takes a key of the verdict that was pressed in the surface", () =>
    play(waits, (page) =>
      Effect.gen(function* () {
        yield* page.mounted(SurfaceBridge, { type: "setData", data: { flagged: [] } });
        yield* page.mounted(SurfaceBridge, { type: "key", key: "g" });
        yield* page.mounted(SurfaceBridge, { type: "key", key: "n" });
        expect(page.root.emitted).toEqual([ReviewEvents.Approved({ data: { flagged: [] } }), ReviewEvents.Skipped()]);
      }),
    ));

  it("presses the same key again when the surface says so again, and nothing for a run that can't be judged", async () => {
    await play(waits, (page) =>
      Effect.gen(function* () {
        // Nothing says what should change yet, so the first is no answer.
        yield* page.mounted(SurfaceBridge, { type: "key", key: "r" });
        yield* page.expect(HtmlLocator.role("alert")).toHaveText(/what should change/);
        yield* page.mounted(SurfaceBridge, { type: "setData", data: { flagged: [2] } });
        yield* page.mounted(SurfaceBridge, { type: "key", key: "r" });
        expect(page.root.emitted).toEqual([ReviewEvents.SentBack({ to: "film", data: { flagged: [2] } })]);
      }),
    );
    await play({ ...waits, run: { status: "running" }, review: null }, (page) =>
      Effect.gen(function* () {
        yield* page.mounted(SurfaceBridge, { type: "key", key: "g" });
        expect(page.root.emitted).toEqual([]);
      }),
    );
  });

  it("keeps what the surface set when it sets more than an answer can hold", () =>
    play(waits, (page) =>
      Effect.gen(function* () {
        yield* page.mounted(SurfaceBridge, { type: "setData", data: { script: "x".repeat(60_000) } });
        yield* page.mounted(SurfaceBridge, { type: "setData", data: { more: "y".repeat(6000) } });
        yield* page.click(button(/^Approve/));
        expect(page.root.emitted).toEqual([ReviewEvents.Approved({ data: { script: "x".repeat(60_000) } })]);
      }),
    ));

  it("hands on what the reviewer attaches beside it", () => {
    const attached = ReviewEvents.Attached({ files: [new File(["hands"], "hands.png", { type: "image/png" })] });
    open(waits).childEmit(Decision, attached).emitted(attached);
  });
});
