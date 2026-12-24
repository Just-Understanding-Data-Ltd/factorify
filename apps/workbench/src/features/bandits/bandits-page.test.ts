import type { Component } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { toast, ToastProvider } from "../../components/ui/sonner";
import { refresh } from "../../lib/queries";
import { navigatePush, navigateReplace, WorkbenchRoute } from "../../lib/routes";
import { anyAnswer, button, escaped, row } from "../../testing";
import { armRow, banditsData, busy, factories, nobodySaidAnything } from "../../testing/fixtures";
import { BanditsPage } from "./bandits-page";
import { DecayBanditsCommand, SampleBanditCommand } from "./queries";

type ArmPacing = NonNullable<(typeof SampleBanditCommand.success.Type)["selected"]["pacing"]>;

const { attr, inside, tag, text } = Locator;
const words = (part: string) => text(part, { exact: false });
const { label, placeholder, role } = HtmlLocator;
const { Bandits } = WorkbenchRoute;
type Props = Component.Props<typeof BanditsPage>;

const dry = armRow({ config_json: '{"role":"baseline","tone":"dry"}' });
const warm = armRow({ id: "arm-2", slug: "warm", trials: 12, reward_sum: 9, ci95: { mean: 0.714, ciLow: 0.486, ciHigh: 0.942 }, isLeader: true });
/** No run was made with it, so that nothing is known of it. */
const quick = armRow({ id: "arm-3", slug: "quick", factory_id: "clips", trials: 0, reward_sum: 0, ci95: { mean: 0.5, ciLow: 0, ciHigh: 1 }, isLeader: true });

const judged = { ...nobodySaidAnything, total: 8, alignment: { ...nobodySaidAnything.alignment, cohensKappa: 0.61, totalPairs: 8, agreementRate: 0.75 } };
const open = (props: Props = {}, arms = [dry, warm, quick]) =>
  HtmlScene.start(BanditsPage, props).loaded("data", banditsData(arms)).loaded("factories", factories).loaded("annotations", judged).loaded("providers", []);

/** The row in this place, counted from 1. */
const place = (at: number) => Locator.make(`row ${at}`, (root) => Locator.all(root, tag("tr")).slice(at, at + 1));

describe("an arm", () => {
  it("says how well it does and how sure that is, in words", () => {
    open()
      .expect(row("warm")).toHaveText(/^warm\s*Best so far\s*Articles\s*active\s*.*12\s*71%\s*likely 49 to 94%$/)
      .expect(row("dry")).toHaveText(/^dry\s*Articles\s*active\s*.*3\s*40%\s*likely 0 to 100%$/)
      .expect(text("3 arms")).toExist();
  });

  // The bandit takes an arm without runs for one that does well every other time. A person took "50%" for a result.
  it("is not known yet, nor the best, before a run was made with it", () => {
    open().expect(row("quick")).toHaveText(/^quick\s*Clips\s*active\s*.*0\s*Not known yet$/);
  });

  it("says what speaks for it or against it, and which arm it was made from", () => {
    const cheap = armRow({ id: "arm-4", slug: "cheap", onFrontier: true, parent_arm_id: "arm-1" });
    const weak = armRow({ id: "arm-5", slug: "weak", recommendedRetire: true, parent_arm_id: "arm-gone" });
    open({}, [dry, { ...warm, onFrontier: true }, cheap, weak])
      .expect(row("cheap")).toHaveText(/^cheap\s*Good trade-off of quality, cost and time\s*Made from dry\s*Articles/)
      .expect(row("weak")).toHaveText(/^weak\s*Worth retiring, well behind the best\s*Articles/)
      .expect(row("warm")).toHaveText(/^warm\s*Best so far\s*Articles/);
  });

  it("stands with the others of its factory, the best first and the unknown last, or as a heading asks", () => {
    const fresh = armRow({ id: "arm-6", slug: "fresh", trials: 0, reward_sum: 0 });
    const arms = [quick, fresh, dry, warm];
    open({}, arms).expect(place(1)).toHaveText(/^warm/).expect(place(2)).toHaveText(/^dry/).expect(place(3)).toHaveText(/^fresh/).expect(place(4)).toHaveText(/^quick/);
    open({ sort: "mean", dir: "asc" }, arms).expect(place(1)).toHaveText(/^dry/).expect(place(2)).toHaveText(/^warm/);
    open({ page: "2" }).click(button("Runs judged")).expectHas(navigateReplace(Bandits({ search: { sort: "trials", dir: "asc" } })));
  });
});

describe("the filters", () => {
  const all = { factory: "articles", arm: "arm-1", q: "d", sort: "mean", dir: "asc" };
  const goesTo = (search: Props) => navigatePush(Bandits({ search }));

  it("are kept in the address, where another factory takes the arm out, and any of them starts at the first page", () => {
    const { arm: _, ...withoutArm } = all;
    const { factory: __, ...withoutBoth } = withoutArm;
    const later = { ...all, page: "2" };
    open(later).change(label("Factory"), "clips").expectHas(goesTo({ ...withoutArm, factory: "clips" }));
    open(later).change(label("Factory"), "").expectHas(goesTo(withoutBoth));
    open(later).change(label("Arm"), "arm-2").expectHas(goesTo({ ...all, arm: "arm-2" }));
    open(later).change(label("Arm"), "").expectHas(goesTo(withoutArm));
    open(later).type(placeholder("Search arms"), "dr").expectHas(navigateReplace(Bandits({ search: { ...all, q: "dr" } })));
  });

  it("offer the arms of the chosen factory only, and while none is chosen all of them by their factories", () => {
    const offered = (value: string) => inside(label("Arm"), attr("value", value));
    open({ factory: "clips" }).expect(offered("arm-3")).toHaveText("quick").expect(offered("arm-1")).toBeAbsent().expect(tag("optgroup")).toBeAbsent();
    open().expect(inside(attr("label", "Articles"), tag("option"))).toHaveCount(2).expect(inside(attr("label", "Clips"), tag("option"))).toHaveText("quick");
    open({}, [{ ...dry, status: "retired" }, warm]).expect(offered("arm-1")).toHaveText("dry (retired)");
  });

  it("choose the factory of an arm along with it", () => {
    open().change(label("Arm"), "arm-3").expectHas(goesTo({ factory: "clips", arm: "arm-3" }));
    open({ arm: "arm-3" }).expect(label("Factory")).toHaveValue("clips").expect(row("quick")).toExist().expect(row("dry")).toBeAbsent();
  });

  it("leave only what they ask for, by any word that a row shows", () => {
    const [rows, none] = [open({ factory: "articles" }), open({ factory: "articles", arm: "arm-2" })];
    rows.expect(row("dry")).toExist().expect(row("warm")).toExist().expect(row("quick")).toBeAbsent().expect(text("2 arms")).toExist();
    none.expect(row("warm")).toExist().expect(row("dry")).toBeAbsent().expect(text("1 arm")).toExist();
    for (const q of ["DRY", "tone"]) open({ q }).expect(row("dry")).toExist().expect(row("warm")).toBeAbsent();
    open({ q: "clips" }).expect(row("quick")).toExist().expect(row("dry")).toBeAbsent();
  });

  it("say so when they find nothing, and can all be taken off at once", () => {
    // Only an address that somebody wrote can ask for an arm of another factory.
    for (const props of [{ factory: "articles", arm: "arm-3" }, { q: "none" }, { arm: "arm-gone" }])
      open(props).expect(text("No arm matches these filters")).toExist().click(button("Clear filters")).expectHas(goesTo({}));
  });

  it("are not to blame when there are no arms, and the page says how to get some", () => {
    open({}, []).expect(text("No arms yet")).toExist().expect(words("Give a factory arms in its code")).toExist().expect(button("Clear filters")).toBeAbsent();
  });
});

describe("how a new run gets its arm", () => {
  const says = (title: string, description?: string) => toast.success({ id: `ban-${title}`, title, ...(description === undefined ? {} : { description }) });

  // The page drew an arm of the first factory, whatever the table was filtered to, and did not say which arm it was.
  it("can be tried for the chosen factory, and the page says which arm it was and why", () => {
    const drawn = (reason: "floor" | "thompson", pacing?: ArmPacing) => ({
      ok: true as const,
      selected: { arm: { id: "arm-2", slug: "warm", role: "explore" as const, version: 1, status: "active" as const, alpha: 10, beta: 4, windowPosts: 12 }, reason, draw: 0.8, ...(pacing ? { pacing } : {}) },
    });
    const draw = () => open({ factory: "articles" }).click(button("Draw an arm")).expectHas(SampleBanditCommand.make({ factoryId: "articles" }).pipe(anyAnswer));
    const answer = 'This time it is "warm"';
    draw().resolve(SampleBanditCommand, drawn("thompson")).sent(ToastProvider, says(answer, "It was drawn by how well each arm does, so another draw can end otherwise. No run was started."));
    draw().resolve(SampleBanditCommand, drawn("floor")).sent(ToastProvider, says(answer, "It has had fewer of the last 100 runs than its share, so it goes first. No run was started."));
    draw().resolve(SampleBanditCommand, drawn("thompson", { multiplier: 1.4, leftOut: [], insteadOf: "arm-1" }))
      .sent(ToastProvider, says(answer, 'It was drawn by how well each arm does, so another draw can end otherwise. Without pacing it would have been "dry". No run was started.'));
    open().expect(button("Draw an arm")).toBeDisabled().expect(words("Choose a factory above")).toExist();
  });

  // The page said that a weekly decay had been applied, though it happens only when somebody asks for it, and each time.
  it("goes less by old results once a person has said so twice, of every factory while none is chosen", () => {
    const less = (factoryId?: string) => DecayBanditsCommand.make({ ...(factoryId ? { factoryId } : {}), decayFactor: 0.95 }).pipe(anyAnswer);
    const asked = role("alertdialog", { name: "Take 5% off the old results?" });
    const ask = (props: Props) => open(props).expect(asked).toBeAbsent().click(button("Take 5% off")).expectNone().expect(asked).toExist();
    const cut = inside(asked, button("Take 5% off"));
    ask({ factory: "articles" }).expect(asked).toHaveText(/Every active arm of Articles loses 5%.*This can't be undone\./).click(cut).expectHas(less("articles"))
      .resolve(DecayBanditsCommand, { ok: true, updatedArms: 2, decayFactor: 0.95 })
      .sent(ToastProvider, says("The old results of 2 arms count less now"))
      .expect(asked).toBeAbsent();
    ask({}).expect(asked).toHaveText(/Every active arm of every factory loses 5%/).click(cut).expectHas(less());
    ask({}).childEmit(...escaped).expectNone().expect(asked).toBeAbsent();
  });

  it("says in the question why nothing was taken off, or in a notice to somebody who has closed that", () => {
    const asked = () => open().click(button("Take 5% off")).click(inside(role("alertdialog"), button("Take 5% off")));
    asked().fail(DecayBanditsCommand, busy).expect(role("alert")).toHaveText("Nothing was taken off. Busy")
      .childEmit(...escaped).click(button("Take 5% off")).expect(role("alertdialog")).toExist().expect(role("alert")).toBeAbsent();
    asked().keepPending(DecayBanditsCommand).childEmit(...escaped).fail(DecayBanditsCommand, busy).sent(ToastProvider, toast.error({ id: "ban-err", title: "That did not work", description: "Busy" }));
  });

  it("goes by a judge, and the page says how often that one agrees with people", () => {
    open().expect(words("Where both the judge and a person marked a run, they agreed 6 times out of 8.")).toExist();
    const unread = HtmlScene.start(BanditsPage, {}).loaded("data", banditsData([dry])).loaded("factories", factories).loaded("providers", []);
    for (const scene of [unread.loadFailed("annotations", busy), unread.loaded("annotations", nobodySaidAnything)]) scene.expect(row("dry")).toExist().expect(words("Where both the judge")).toBeAbsent();
  });
});

describe("the page", () => {
  it("can be read again at any time", () => {
    open().click(button("Refresh")).expectHas(refresh("all"));
  });

  // Without the factories no arm can be drawn, so reading only the arms again would not be enough.
  it("is read again with all that it shows when the arms could not be read", () => {
    HtmlScene.start(BanditsPage, {}).loadFailed("data", busy).loadFailed("factories", busy).loadFailed("annotations", busy).loaded("providers", [])
      .click(button("Try again")).expectHas(refresh("all"));
  });

  it("says why when something it was asked to do failed", () => {
    open({ factory: "articles" }).click(button("Draw an arm")).fail(SampleBanditCommand, busy).sent(ToastProvider, toast.error({ id: "ban-err", title: "That did not work", description: "Busy" }));
  });
});
