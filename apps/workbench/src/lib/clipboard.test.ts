import { describe, expect, it, vi } from "@effect/vitest";
import { Effect } from "effect";
import { copies } from "./clipboard";
import { copyText } from "./utils";

/** A browser that offers a page no clipboard, and copies by the old way if `lets`. */
const withoutClipboard = (lets: boolean) => {
  const given: Array<string> = [];
  let onCopy: ((event: object) => void) | undefined;
  const selection = { selectAllChildren: vi.fn<(node: object) => void>(), removeAllRanges: vi.fn<() => void>() };
  const shown = { id: "secret" };
  const body = { id: "all" };
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("getSelection", () => selection);
  vi.stubGlobal("document", {
    body,
    getElementById: (id: string) => (id === shown.id ? shown : null),
    addEventListener: (_: string, listener: (event: object) => void) => {
      onCopy = listener;
    },
    removeEventListener: () => {
      onCopy = undefined;
    },
    execCommand: () => {
      if (lets) onCopy?.({ preventDefault: () => {}, clipboardData: { setData: (_: string, text: string) => given.push(text) } });
      return lets;
    },
  });
  return { given, selection, shown, body };
};

describe("copying a text", () => {
  it.effect("uses the clipboard of the browser", () => Effect.gen(function* () {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    expect(yield* copies("pnpm test")).toBe(true);
    copyText("run_1");
    expect(writeText.mock.calls).toEqual([["pnpm test"], ["run_1"]]);
  }));

  // A page has no clipboard when it was opened over plain http, unless on the computer that serves it.
  it.effect("goes the old way where there is none, and leaves nothing selected", () => Effect.gen(function* () {
    const { given, selection, body } = withoutClipboard(true);
    expect(yield* copies("two\nlines")).toBe(true);
    copyText("run_1");
    expect(given).toEqual(["two\nlines", "run_1"]);
    expect(selection.selectAllChildren).toHaveBeenCalledWith(body);
    expect(selection.removeAllRanges).toHaveBeenCalledTimes(2);
  }));

  it("goes the old way when the browser refuses", async () => {
    const { given } = withoutClipboard(true);
    vi.stubGlobal("navigator", { clipboard: { writeText: () => Promise.reject(new Error("NotAllowedError")) } });
    expect(await Effect.runPromise(copies("a secret"))).toBe(true);
    copyText("run_1");
    await vi.waitFor(() => expect(given).toEqual(["a secret", "run_1"]));
  });

  it.effect("says that it could not, and leaves the text selected where it is shown", () => Effect.gen(function* () {
    const { selection, shown } = withoutClipboard(false);
    expect(yield* copies("a secret", shown.id)).toBe(false);
    expect(selection.selectAllChildren).toHaveBeenCalledExactlyOnceWith(shown);
    expect(selection.removeAllRanges).not.toHaveBeenCalled();
    expect(yield* copies("a text that is not on the page")).toBe(false);
    expect(selection.removeAllRanges).toHaveBeenCalledOnce();
  }));
});
