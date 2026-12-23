import { Effect, Fiber, Stream } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { makeOnePlayer } from "./one-player";

afterEach(() => vi.unstubAllGlobals());

class Player extends EventTarget {
  pause = vi.fn<() => void>();
}
class Started extends Event {
  constructor(override readonly target: Player) {
    super("play");
  }
}

it("stops what plays when something else is started", async () => {
  const [film, sound] = [new Player(), new Player()];
  class Page extends EventTarget {
    querySelectorAll = (kind: string) => [kind === "video" ? film : sound];
  }
  const page = new Page();
  vi.stubGlobal("document", page);
  const listening = Effect.runFork(Stream.runDrain(makeOnePlayer()));
  // It listens from a moment after it is asked to.
  await vi.waitFor(() => {
    page.dispatchEvent(new Started(sound));
    expect(film.pause).toHaveBeenCalled();
  });
  expect(sound.pause).not.toHaveBeenCalled();
  await Effect.runPromise(Fiber.interrupt(listening));
});
