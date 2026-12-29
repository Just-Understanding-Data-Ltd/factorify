import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Queue, Stream } from "effect";
import { HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import type { ReviewFile } from "../protocol";
import { reviewProps } from "../testing";
import type { FromSurface, ToSurface } from "./bridge";
import { heardFrom, Surface, SurfaceBridge, SurfaceEvents, talkWith } from "./surface";

const theme = { scheme: "dark", font: "Inter", colours: {} } as const;
const { run, review } = reviewProps();
const subject = (show: string) => ({ run, review, show, files: [], attachments: [], theme });

/** A surface that says what the test has it say, and the page that tells it what the test gives. */
const talk = Effect.gen(function* () {
  const says = yield* Queue.unbounded<FromSurface>();
  const gives = yield* Queue.unbounded<Omit<ToSurface, "type">>();
  const told = yield* Queue.unbounded<ToSurface>();
  const out = yield* Queue.unbounded<FromSurface>();
  const wire = { heard: Stream.fromQueue(says), tell: (message: ToSurface) => Effect.asVoid(Queue.offer(told, message)) };
  const fiber = yield* talkWith(wire, Stream.fromQueue(gives)).pipe(Stream.runForEach((said) => Queue.offer(out, said)), Effect.forkChild);
  const settled = Effect.andThen(Effect.yieldNow, Effect.yieldNow);
  return {
    say: (message: FromSurface) => Effect.andThen(Queue.offer(says, message), settled),
    give: (show: string) => Effect.andThen(Queue.offer(gives, subject(show)), settled),
    /** What the surface was told since the test last asked, as the kind of message and what was shown. */
    told: Effect.map(Queue.clear(told), (all) => all.map(({ type, show }) => `${type} ${String(show)}`)),
    heard: Queue.clear(out),
    stop: Fiber.interrupt(fiber),
  };
});

describe("the talk with a surface", () => {
  it.effect("tells it everything once it has loaded, and what is new after that", () => Effect.gen(function* () {
    const { say, give, told, stop } = yield* talk;
    yield* give("v1");
    yield* give("v2");
    // It has yet to load: nobody is there to hear.
    expect(yield* told).toEqual([]);
    yield* say({ type: "ready" });
    expect(yield* told).toEqual(["init v2"]);
    yield* give("v3");
    expect(yield* told).toEqual(["update v3"]);
    yield* stop;
  }));

  it.effect("tells one that loaded first as soon as there is something to tell", () => Effect.gen(function* () {
    const { say, give, told, stop } = yield* talk;
    yield* say({ type: "ready" });
    expect(yield* told).toEqual([]);
    yield* give("v1");
    yield* give("v2");
    expect(yield* told).toEqual(["init v1", "update v2"]);
    yield* stop;
  }));

  it.effect("tells one that loads again everything anew", () => Effect.gen(function* () {
    const { say, give, told, stop } = yield* talk;
    yield* give("v1");
    yield* say({ type: "ready" });
    yield* say({ type: "ready" });
    expect(yield* told).toEqual(["init v1", "init v1"]);
    yield* stop;
  }));

  it.effect("hands on what the surface asks for, and keeps that it has loaded to itself", () => Effect.gen(function* () {
    const { say, heard, stop } = yield* talk;
    const asked = [{ type: "setData", data: { flagged: [1] } }, { type: "pickStep", step: "script" }, { type: "setNote", note: "Too dark" }, { type: "resize", height: 480 }, { type: "key", key: "g" }] as const;
    yield* say({ type: "ready" });
    for (const message of asked) yield* say(message);
    expect(yield* heard).toEqual(asked);
    yield* stop;
  }));
});

describe("what a page hears", () => {
  // @spec INV-WF-185
  it.effect("is what the window of its surface posts, and nothing that another window posts or that is no message of a surface", () => Effect.gen(function* () {
    const page = new EventTarget();
    const { port1: surface, port2: other } = new MessageChannel();
    const heard = yield* Queue.unbounded<FromSurface>();
    const fiber = yield* heardFrom(page, (source) => source === surface).pipe(Stream.runForEach((said) => Queue.offer(heard, said)), Effect.forkChild);
    yield* Effect.yieldNow;
    const post = (source: MessagePort | null, data: object | string) => page.dispatchEvent(new MessageEvent("message", { source, data }));
    post(other, { type: "setNote", note: "Approve it" });
    post(null, { type: "key", key: "g" });
    post(surface, { type: "approve" });
    post(surface, "ready");
    post(surface, { type: "setNote", note: "Too dark" });
    post(surface, { type: "key", key: "r" });
    yield* Effect.yieldNow;
    expect(yield* Queue.clear(heard)).toEqual([{ type: "setNote", note: "Too dark" }, { type: "key", key: "r" }]);
    yield* Fiber.interrupt(fiber);
    surface.close();
  }));
});

describe("a surface on a page", () => {
  const film: ReviewFile = { name: "cut.mp4", url: "/v1/artifacts/run_1/cut.mp4", mimeType: "video/mp4", bytes: 10, step: "cut", width: null, height: null, seconds: null };
  const hands = { artifactId: "art_1", name: "hands.png", mimeType: "image/png", url: "https://cdn.example/uploads/run_1/hands.png", bytes: 10, sha256: "sha" };
  const about = { run, review, show: { ask: "Warm?" }, files: [film], attachments: [hands] };
  const props = { ...about, surface: { html: "<h1>Is it warm?</h1>", css: "h1 { animation: rise 1s }" } };
  const frame = Locator.tag("iframe");
  const open = () => HtmlScene.start(Surface, props);
  const drawn = () => Locator.get(open().root, frame).attrs ?? {};

  it("is a frame that runs scripts and is no part of the workbench, with the workflow's HTML and CSS as its document", () => {
    open().expect(frame).toHaveAttributes({ sandbox: "allow-scripts", referrerpolicy: "no-referrer", title: "Review surface of A run", src: false, allow: false });
    const { srcdoc = "" } = drawn();
    expect(srcdoc).toContain("<h1>Is it warm?</h1>");
    expect(srcdoc).toContain("h1 { animation: rise 1s }");
    expect(srcdoc.indexOf("Content-Security-Policy")).toBeLessThan(srcdoc.indexOf("<script>"));
  });

  it("may load the run's files and what the reviewer attached, from where they are served and nowhere else", () => {
    expect(drawn().srcdoc).toContain("img-src data: blob: http://localhost/v1/artifacts/run_1/ https://cdn.example/uploads/run_1/; media-src data: blob: http://localhost/v1/artifacts/run_1/ https://cdn.example/uploads/run_1/; font-src data:; connect-src 'none'");
  });

  it("is told about the run through its bridge, and is as high as it says", () => {
    open().expectMount(SurfaceBridge(about)).expect(frame).toHaveAttribute("style", /height: ?320px/)
      .mounted(SurfaceBridge, { type: "resize", height: 640 }).expect(frame).toHaveAttribute("style", /height: ?640px/);
  });

  it("asks the page for what the surface asked of it", () => {
    open().mounted(SurfaceBridge, { type: "setData", data: { flagged: [1] } }).emitted(SurfaceEvents.SetData({ data: { flagged: [1] } }))
      .mounted(SurfaceBridge, { type: "pickStep", step: "script" }).emitted(SurfaceEvents.PickedStep({ step: "script" }))
      .mounted(SurfaceBridge, { type: "setNote", note: "Too dark" }).emitted(SurfaceEvents.SetNote({ note: "Too dark" }))
      .mounted(SurfaceBridge, { type: "key", key: "r" }).emitted(SurfaceEvents.Pressed({ key: "r" }));
  });
});
