/** The pages runs are reviewed and compared on. A vertical brings them, one file each: `verticals/<vertical>/review/<name>.ts`. */
import { ComparePage, ReviewPage, standardComparison } from "@factorify/sdk/review";
import { Option, Schema } from "effect";
import { Component } from "effect/ui";

const inVerticals = import.meta.glob(["@verticals/*/review/*.ts", "!**/*.test.ts"]);

const decodeModule = Schema.decodeUnknownOption(Schema.Struct({ default: Schema.instanceOf(ReviewPage), compare: Schema.optionalKey(Schema.instanceOf(ComparePage)) }));

/** The pages in these files. Each is loaded when a run is first reviewed on it. */
export const pagesIn = (files: typeof inVerticals) =>
  Object.entries(files).flatMap(([path, importFile]) => {
    const [, vertical, name] = /([^/]+)\/review\/([^/]+)\.ts$/.exec(path) ?? [];
    if (vertical === undefined || name === undefined) return [];
    const file = `verticals/${vertical}/review/${name}.ts`;
    const load = async () => {
      const page = decodeModule(await importFile());
      if (Option.isNone(page)) throw new Error(`${file} has no default export made with reviewPage, or a \`compare\` that is not made with comparePage`);
      return page.value;
    };
    return [
      {
        name,
        file,
        load,
        component: Component.lazy(file, async () => (await load()).default.component),
        /** What two of its results are compared on: the standard page when the file brings none. */
        comparison: Component.lazy(`${file}#compare`, async () => ((await load()).compare ?? standardComparison).component),
      },
    ];
  });
export type VerticalPage = ReturnType<typeof pagesIn>[number];

export const reviewPages = pagesIn(inVerticals);

/** Null is the standard page, and `problem` says why when another was meant. */
export interface ChosenPage {
  readonly page: VerticalPage | null;
  readonly problem: string | null;
}

/** The page for a factory's runs: the one the workflow asks for, or else the one named after the factory. */
export const choosePage = (pages: ReadonlyArray<VerticalPage>, { page: asked, factoryId }: { readonly page: string | null; readonly factoryId: string }): ChosenPage => {
  const name = asked ?? factoryId;
  const found = pages.filter((page) => page.name === name);
  if (found.length > 1) return { page: null, problem: `Two verticals have a review page of this name: ${found.map(({ file }) => file).join(" and ")}. Rename one of them.` };
  const [page = null] = found;
  const missing = page === null && asked !== null;
  return { page, problem: missing ? `The workflow asks for the review page "${asked}", which this workbench was built without. Add review/${asked}.ts to its vertical, then build the workbench again.` : null };
};
