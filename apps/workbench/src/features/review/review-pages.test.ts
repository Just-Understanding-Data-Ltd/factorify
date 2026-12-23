import { comparePage, reviewPage, standardComparison, standardPage } from "@factorify/sdk/review";
import { describe, expect, it } from "vitest";
import { choosePage, pagesIn, reviewPages } from "./review-pages";

const page = () => Promise.resolve({ default: reviewPage(standardPage.component) });

const pages = pagesIn({
  "../../verticals/films/review/shorts.ts": page,
  "../../verticals/films/review/talking-head.ts": page,
  "/verticals/films/review/twice.ts": page,
  "/verticals/other/review/twice.ts": page,
});

describe("the page a run is reviewed on", () => {
  it("is the one named after its factory", () => {
    expect(choosePage(pages, { page: null, factoryId: "shorts" })).toMatchObject({ page: { name: "shorts", file: "verticals/films/review/shorts.ts" }, problem: null });
  });

  it("is the one its workflow asks for", () => {
    expect(choosePage(pages, { page: "talking-head", factoryId: "shorts" })).toMatchObject({ page: { file: "verticals/films/review/talking-head.ts" }, problem: null });
  });

  it("is the standard one for a factory that has none", () => {
    expect(choosePage(pages, { page: null, factoryId: "letters" })).toEqual({ page: null, problem: null });
  });

  it("is the standard one, and says why, when the one its workflow asks for is not there", () => {
    const { page: chosen, problem } = choosePage(pages, { page: "cut", factoryId: "shorts" });
    expect(chosen).toBeNull();
    expect(problem).toContain("review/cut.ts");
  });

  it("is the standard one, and says why, when two verticals have a page of that name", () => {
    const { page: chosen, problem } = choosePage(pages, { page: null, factoryId: "twice" });
    expect(chosen).toBeNull();
    expect(problem).toContain("verticals/films/review/twice.ts and verticals/other/review/twice.ts");
  });
});

describe("a page's file", () => {
  it("has to have a page as its default export, and one to compare on under `compare` if it has any", async () => {
    const [wrong, both, neither] = pagesIn({
      "/verticals/films/review/shorts.ts": () => Promise.resolve({ Page: standardPage }),
      "/verticals/films/review/both.ts": () => Promise.resolve({ default: standardPage, compare: comparePage(standardComparison.component) }),
      "/verticals/films/review/neither.ts": () => Promise.resolve({ default: standardPage, compare: standardPage }),
    });
    await expect(wrong?.load()).rejects.toThrow("verticals/films/review/shorts.ts has no default export made with reviewPage");
    expect(await both?.load()).toHaveProperty("compare");
    await expect(neither?.load()).rejects.toThrow("not made with comparePage");
  });

  it("is found in this checkout's verticals", () => {
    expect(reviewPages.map(({ file }) => file)).toContain("verticals/example/review/example-editorial.ts");
  });

  it.each(reviewPages)("$file can be loaded", async ({ load }) => {
    expect(await load()).toBeDefined();
  });
});
