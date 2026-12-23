import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { HtmlPlay, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { describe, expect, it, vi } from "vitest";
import { button } from "../../testing";
import { CopyField } from "./copy-field";

const { text } = Locator;
const address = "http://factory.example/v1/webhooks/wh-1/ingest";
const byHand = text("This browser did not let Factorify copy it. It is selected now, so you can copy it yourself.");

const mounted = HtmlPlay.make(CopyField, { id: "address", label: "Address", text: address });

/** The field as it runs, with what the browser offers. */
const inBrowser = <A, E>(browser: { readonly navigator: object; readonly document: object }, use: (field: Effect.Success<typeof mounted>) => Effect.Effect<A, E, Effect.Services<typeof mounted>>) => {
  for (const [name, value] of Object.entries(browser)) vi.stubGlobal(name, value);
  return mounted.pipe(
    Effect.flatMap(use),
    Effect.scoped,
    Effect.provide(Layer.mergeAll(TestHtmlHost.layer(), TestClock.layer()).pipe(Layer.provideMerge(TestHost.layer()))),
    Effect.runPromise,
  );
};

describe("a field to copy", () => {
  it("shows the whole text, copies it, and says so for a moment", () => {
    const writeText = vi.fn(() => Promise.resolve());
    return inBrowser({ navigator: { clipboard: { writeText } }, document: {} }, (field) =>
      Effect.gen(function* () {
        yield* field.expect(text(address)).toExist();
        yield* field.click(button("Copy address"));
        expect(writeText).toHaveBeenCalledExactlyOnceWith(address);
        yield* field.expect(button("Copied address")).toExist();
        yield* TestClock.adjust("2 seconds");
        yield* field.expect(button("Copy address")).toExist();
        yield* field.expect(byHand).toBeAbsent();
      }),
    );
  });

  it("says when the browser does not let it, and leaves the text selected", () => {
    const shown = { id: "address" };
    const selectAllChildren = vi.fn<(node: object) => void>();
    vi.stubGlobal("getSelection", () => ({ selectAllChildren }));
    const document = { getElementById: (id: string) => (id === "address" ? shown : null), addEventListener: () => {}, removeEventListener: () => {}, execCommand: () => false };
    return inBrowser({ navigator: {}, document }, (field) =>
      Effect.gen(function* () {
        yield* field.click(button("Copy address"));
        yield* field.expect(byHand).toExist();
        expect(selectAllChildren).toHaveBeenCalledExactlyOnceWith(shown);
      }),
    );
  });
});
