import type { Annotation, Contest } from "@factorify/sdk/protocol";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { navigatePush, navigateReplace, openComparisonPage, WorkbenchRoute } from "../../lib/routes";
import { button, choice, link, row } from "../../testing";
import { factories, nobodySaidAnything } from "../../testing/fixtures";
import { AnnotationsPage } from "./annotations-page";

const { tag, text } = Locator;
const { Annotations } = WorkbenchRoute;

describe("what people said about runs", () => {
  const said = (id: string, over: Partial<Annotation>): Annotation => ({
    id, runId: "run_1", runTitle: "Tides", factoryId: "articles", verdict: "good", reviewer: "operator", note: null, tags: [], review: null, comparison: null, data: {}, attachments: [],
    judgePassed: null, createdAt: "2026-12-21T07:00:00Z", ...over,
  });
  const page = (annotations: ReadonlyArray<Annotation>) => ({
    annotations, total: 40, hasMore: true, nextCursor: "c2", alignment: { ...nobodySaidAnything.alignment, totalPairs: 8, agreementRate: 0.75 },
  });
  const article = said("a1", { note: "Clear", tags: ["great"], data: { clarity: 4, faults: ["filler"] }, judgePassed: false });
  const clip = said("a2", { runId: "run_2", runTitle: "Moons", factoryId: "clips", verdict: "rewind", review: "cut", data: { likeness: 2 }, judgePassed: true });
  const later = { q: "tide", verdict: "good", sort: "when", dir: "asc", cursor: "c1" };
  const { cursor: _, ...ordered } = later;
  const open = (props: Partial<typeof later & { factory: string; run: string; tag: string }> = {}, annotations = [article, clip]) =>
    HtmlScene.start(AnnotationsPage, props).loaded("factories", factories).loaded("contests", []).loaded("page", page(annotations));
  const heading = (name: string) => tag("th").pipe(Locator.and(text(name)));

  it("is one list for every factory, with each page's own fields beside the verdict", () => {
    open()
      .expect(text("40 annotations. The judge agrees with 75% of 8 verdicts.")).toExist()
      .expect(row("Tides")).toHaveText(/Articles.*approved.*Clear.*great.*clarity.*4.*faults.*filler.*operator.*did not pass/)
      .expect(row("Moons")).toHaveText(/Clips.*sent back.*at cut.*likeness.*2.*operator.*passed/)
      .expect(button("clarity")).toBeAbsent();
  });

  it("shows the pictures and films that went with what was said", () => {
    const hands = { artifactId: "art_1", name: "hands.png", mimeType: "image/png", url: "/v1/artifacts/run_1/hands.png", bytes: 2048, sha256: "sha" };
    open({}, [said("a1", { verdict: "rewind", attachments: [hands] }), clip])
      .expect(HtmlLocator.role("img", { name: "hands.png" })).toHaveAttribute("src", "/v1/artifacts/run_1/hands.png")
      .expect(HtmlLocator.role("list", { name: "Attached" })).toHaveCount(1)
      .expect(button("Remove hands.png")).toBeAbsent();
  });

  it("says one verdict for one", () => {
    HtmlScene.start(AnnotationsPage, {})
      .loaded("factories", factories)
      .loaded("contests", [])
      .loaded("page", { ...page([article]), total: 1, alignment: { ...nobodySaidAnything.alignment, totalPairs: 1, agreementRate: 1 } })
      .expect(text("1 annotation. The judge agrees with 100% of 1 verdict.")).toExist();
  });

  it("has a column for each field once all the rows are of one factory", () => {
    open({ factory: "articles" }, [article, said("a3", { data: { clarity: 2 } })])
      .expect(button("clarity")).toExist()
      .expect(button("faults")).toExist()
      .expect(heading("Fields")).toBeAbsent()
      .click(button("clarity"))
      .expectHas(navigateReplace(Annotations({ search: { factory: "articles", sort: "field:clarity", dir: "asc" } })));
  });

  it("is filtered by factory, run, verdict, tag and text, from the first page on", () => {
    open(later).change(choice("clips"), "clips").expectHas(navigatePush(Annotations({ search: { ...ordered, factory: "clips" } })));
    open(later).change(choice("rewind"), "rewind").expectHas(navigatePush(Annotations({ search: { ...ordered, verdict: "rewind" } })));
    open(later).click(button("Show only Moons")).expectHas(navigatePush(Annotations({ search: { ...ordered, run: "run_2" } })));
    open(later).click(button("great")).expectHas(navigatePush(Annotations({ search: { ...ordered, tag: "great" } })));
    open(later).type(HtmlLocator.label("Search notes, tags, fields and runs"), " moon ").expectHas(navigateReplace(Annotations({ search: { ...ordered, q: " moon " } })));
  });

  it("leads back to the comparison that something was said in", () => {
    open({}, [said("a4", { verdict: "better", comparison: "cmp_1" })]).expect(row("Tides")).toHaveText(/better of two/).click(button("See both")).expectHas(openComparisonPage("cmp_1"));
  });

  it("counts which settings and versions were preferred, and says when that may be chance", () => {
    const contest = (over: Partial<Contest>): Contest => ({ factoryId: "clips", by: "arm", one: "opus", other: "sonnet", oneBetter: 9, otherBetter: 1, same: 0, chance: 0.021, ...over });
    open().expect(text("Which was better")).toBeAbsent();
    open()
      .loaded("contests", [contest({}), contest({ by: "version", one: "1.2.0", other: "1.1.0", oneBetter: 2, otherBetter: 1, same: 3, chance: 1 })])
      .expect(row("opus")).toHaveText(/clips.*opus.*9.*sonnet.*1.*0.*2% of the time/)
      .expect(row("version 1.2.0")).toHaveText(/2.*version 1.1.0.*1.*3.*Too close to tell/);
  });

  it("lets go of a run when another factory is picked, and of any filter by itself", () => {
    open({ factory: "articles", run: "run_1" }, [article]).change(choice("clips"), "clips").expectHas(navigatePush(Annotations({ search: { factory: "clips" } })));
    open({ run: "run_1", tag: "great" }, [article]).click(button("Show every run")).expectHas(navigatePush(Annotations({ search: { tag: "great" } })));
    open({ run: "run_1", tag: "great" }, [article]).click(button("Show every tag")).expectHas(navigatePush(Annotations({ search: { run: "run_1" } })));
  });

  it("goes on by cursor and back the way it came, and links to a run's review", () => {
    const next = { ...ordered, cursor: "c2" };
    open(later)
      .click(button("Next")).keepPending(navigatePush(Annotations({ search: next }))).props(next).loaded("page", page([article, clip]))
      .click(button("Previous")).expectHas(navigatePush(Annotations({ search: later })));
    open().expect(link("Moons")).toHaveAttribute("href", "/annotate/run_2");
  });

  it("says whether nobody has said anything, or nothing matches", () => {
    open({}, []).expect(text("Nobody has said anything yet")).toExist();
    open({ tag: "great" }, []).expect(text("No annotation matches")).toExist();
  });
});
