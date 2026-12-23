import type { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import type { ReviewFile } from "../protocol";
import { reviewProps, type TestReview } from "../testing";
import { Decision } from "./decision";
import { ReviewEvents } from "./page";
import { StandardReview } from "./standard";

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
