import { Effect, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { HtmlPlay, HtmlScene, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { describe, expect, it, vi } from "vitest";
import { button, escaped } from "../../../testing";
import { SecretOnce, SecretOnceEvents } from "./secret-once";

const { text } = Locator;
const SECRET = "whsec_shown_once";
const props = { secret: Redacted.make(SECRET), name: "Billing", rotated: false, returnTo: "new" };
const byHand = text("This browser did not let Factorify copy it. It is selected now, so you can copy it yourself.");

const mounted = HtmlPlay.make(SecretOnce, props);

/** The dialog as it runs, with what the browser offers. */
const inBrowser = <A, E>(browser: { readonly navigator: object; readonly document: object }, use: (shown: Effect.Success<typeof mounted>) => Effect.Effect<A, E, Effect.Services<typeof mounted>>) => {
  for (const [name, value] of Object.entries(browser)) vi.stubGlobal(name, value);
  return mounted.pipe(
    Effect.flatMap(use),
    Effect.scoped,
    Effect.provide(Layer.mergeAll(TestHtmlHost.layer(), TestClock.layer()).pipe(Layer.provideMerge(TestHost.layer()))),
    Effect.runPromise,
  );
};

describe("a signing secret, shown once", () => {
  it("shows the whole secret, says that this is the only time, and how a delivery is signed with it", () => {
    const shown = HtmlScene.start(SecretOnce, props);
    shown.expect(text('"Billing" is told from now on')).toExist().expect(text(SECRET, { exact: true })).toHaveCount(1);
    shown.expect(text("This is the only time that it is shown. Keep it where the receiver keeps its secrets")).toExist().expect(text("X-Factorify-Signature")).toExist();
    HtmlScene.start(SecretOnce, { ...props, rotated: true }).expect(text('The new secret of "Billing"')).toExist().expect(text("If it gets lost, rotate the secret again.")).toExist();
  });

  it("is closed only by who says that they kept it, so that a stray key does not take the only showing away", () => {
    HtmlScene.start(SecretOnce, props).childEmit(...escaped).expectNone().expect(text(SECRET, { exact: true })).toExist().expect(button("Close")).toBeDisabled()
      .click(button("I have kept it")).emitted(SecretOnceEvents.Closed());
  });

  it("holds the secret where nothing writes it down: what is kept and passed on says only that it is redacted", () => {
    const { props: given, pending } = HtmlScene.start(SecretOnce, props).click(button("Copy the signing secret")).current;
    expect(pending).toHaveLength(1);
    expect(JSON.stringify([given, pending.map(({ command }) => command.args)])).not.toContain(SECRET);
    expect(String(given.secret)).toBe("<redacted>");
  });

  it("copies it, and says so for a moment", () => {
    const writeText = vi.fn(() => Promise.resolve());
    return inBrowser({ navigator: { clipboard: { writeText } }, document: {} }, (shown) =>
      Effect.gen(function* () {
        yield* shown.click(button("Copy the signing secret"));
        expect(writeText).toHaveBeenCalledExactlyOnceWith(SECRET);
        yield* shown.expect(button("Copied the signing secret")).toExist();
        yield* TestClock.adjust("2 seconds");
        yield* shown.expect(button("Copy the signing secret")).toExist();
        yield* shown.expect(byHand).toBeAbsent();
      }),
    );
  });

  it("says when the browser does not let it, and leaves the secret selected", () => {
    const shownIn = { id: "signing-secret" };
    const selectAllChildren = vi.fn<(node: object) => void>();
    vi.stubGlobal("getSelection", () => ({ selectAllChildren }));
    const document = { getElementById: (id: string) => (id === "signing-secret" ? shownIn : null), addEventListener: () => {}, removeEventListener: () => {}, execCommand: () => false };
    return inBrowser({ navigator: {}, document }, (shown) =>
      Effect.gen(function* () {
        yield* shown.click(button("Copy the signing secret"));
        yield* shown.expect(byHand).toExist();
        expect(selectAllChildren).toHaveBeenCalledExactlyOnceWith(shownIn);
      }),
    );
  });
});
