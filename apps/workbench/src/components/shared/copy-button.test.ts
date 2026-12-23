import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { HtmlPlay } from "effect/ui/html/testing";
import { TestHost } from "effect/ui/testing";
import { describe, expect, it, vi } from "vitest";
import { button } from "../../testing";
import { CopyButton } from "./copy-button";

const mounted = HtmlPlay.make(CopyButton, { text: "pnpm test", label: "Copy code" });
const played = <A, E>(use: (play: Effect.Success<typeof mounted>) => Effect.Effect<A, E>) =>
  mounted.pipe(Effect.flatMap(use), Effect.scoped, Effect.provide(Layer.provideMerge(TestHost.layer(), TestClock.layer())), Effect.runPromise);

describe("a button that copies", () => {
  it("puts the text on the clipboard, says so, and is itself again soon after", () => {
    const written: Array<string> = [];
    vi.stubGlobal("navigator", { clipboard: { writeText: (text: string) => Promise.resolve(written.push(text)) } });
    return played((play) =>
      Effect.gen(function* () {
        yield* play.click(button("Copy code"));
        yield* play.expect(button("Copied")).toExist();
        expect(written).toEqual(["pnpm test"]);
        yield* TestClock.adjust("3 seconds");
        yield* play.expect(button("Copy code")).toExist();
      }),
    );
  });

  // A browser gives a page no clipboard when it was opened over plain http from another computer.
  it("says when the browser does not let it", () => {
    vi.stubGlobal("navigator", {});
    return played((play) => play.click(button("Copy code")).pipe(Effect.andThen(play.expect(button("Could not copy")).toExist())));
  });
});
