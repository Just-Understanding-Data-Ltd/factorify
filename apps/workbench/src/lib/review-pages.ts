/** The pages runs are reviewed on. A vertical brings them, one file each: `verticals/<vertical>/review/<name>.ts`. */
import type { ReviewSubject } from "@factorify/sdk/protocol";
import { ReviewPage } from "@factorify/sdk/review";
import { Option, Schema } from "effect";
import { Component } from "effect/ui";

const inVerticals = import.meta.glob(["@verticals/*/review/*.ts", "!**/*.test.ts"]);

const decodeModule = Schema.decodeUnknownOption(Schema.Struct({ default: Schema.instanceOf(ReviewPage) }));

/** The pages in these files. Each is loaded when a run is first reviewed on it. */
export const pagesIn = (files: typeof inVerticals) =>
  Object.entries(files).flatMap(([path, importFile]) => {
    const [, vertical, name] = /([^/]+)\/review\/([^/]+)\.ts$/.exec(path) ?? [];
    if (vertical === undefined || name === undefined) return [];
    const file = `verticals/${vertical}/review/${name}.ts`;
    const load = async () => {
      const page = decodeModule(await importFile());
      if (Option.isNone(page)) throw new Error(`${file} has no default export made with reviewPage`);
      return page.value.default.component;
    };
    return [{ name, file, load, component: Component.lazy(file, load) }];
  });
type VerticalPage = ReturnType<typeof pagesIn>[number];

export const reviewPages = pagesIn(inVerticals);

/** The page for a run: the one its workflow asks for, or else its factory's. Null is the standard page, and `problem` says why when another was meant. */
export const choosePage = (
  pages: ReadonlyArray<VerticalPage>,
  { page: asked, run }: Pick<ReviewSubject, "page" | "run">,
): { readonly page: VerticalPage | null; readonly problem: string | null } => {
  const name = asked ?? run.factoryId;
  const found = pages.filter((page) => page.name === name);
  if (found.length > 1) return { page: null, problem: `Two verticals have a review page of this name: ${found.map(({ file }) => file).join(" and ")}. Rename one of them.` };
  const [page = null] = found;
  const missing = page === null && asked !== null;
  return { page, problem: missing ? `The workflow asks for the review page "${asked}", which this workbench was built without. Add review/${asked}.ts to its vertical, then build the workbench again.` : null };
};
