/** Has one film or sound play at a time: starting one stops the others, as two that are compared would talk over each other. */
import { Effect, Stream } from "effect";

export const makeOnePlayer = () =>
  typeof document === "undefined"
    ? Stream.empty
    : // `play` does not bubble, so it is heard on its way down.
      Stream.fromEventListener<Event>(document, "play", { capture: true }).pipe(
        Stream.tap(({ target }) =>
          Effect.sync(() => {
            for (const player of [...document.querySelectorAll("video"), ...document.querySelectorAll("audio")]) if (player !== target) player.pause();
          }),
        ),
        Stream.drain,
      );
