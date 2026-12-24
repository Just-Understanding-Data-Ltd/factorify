/** Whether the runs of a factory wait for a person, and what becomes of those that wait already. */
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { ToggleGroup, ToggleGroupEvents } from "effect/ui/kit";
import { Locator, Scene } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { ApprovalsPage } from "./approvals-page";
import { FactoryApproval } from "./components/factory-approval";
import { ChooseApprovalCommand, LetGoOnCommand, NeverWaitCommand } from "./queries";
import { toast, ToastProvider } from "../../components/ui/sonner";
import type { ApprovalRow, FactoryRow } from "../../lib/types";
import { navigatePush, WorkbenchRoute } from "../../lib/routes";
import { anyAnswer, button } from "../../testing";
import { busy, factoryRow } from "../../testing/fixtures";

const { text } = Locator;

type Approval = FactoryRow["approval"];
const always = { mode: "needs_human_approve", minScore: null } as const;
const never = { mode: "review_after", minScore: null } as const;
const from88 = { mode: "auto_approve", minScore: 88 } as const;
const byCode = (rule: Approval["byCode"]): Approval => ({ ...rule, isChosen: false, byCode: rule });
const chosen = (rule: Approval["byCode"], code: Approval["byCode"] = always): Approval => ({ ...rule, isChosen: true, byCode: code });

describe("whether the runs of a factory wait", () => {
  const open = (approval: Approval, over: Partial<typeof FactoryApproval.props.Type> = {}) =>
    HtmlScene.start(FactoryApproval, { factoryId: "films", name: "Films", approval, passMark: 85, waiting: 0, ...over });
  const score = HtmlLocator.role("textbox");
  /** Presses one of the three choices. What a press on them does is the kit's to test. */
  const pick = (scene: ReturnType<typeof open>, mode: Approval["mode"]) =>
    scene.childEmit(ToggleGroup, "When runs of Films wait for you", ToggleGroupEvents.Toggled({ value: [mode] }));
  const chose = (rule: Approval["byCode"] | null) => ChooseApprovalCommand.make({ factoryId: "films", rule }).pipe(anyAnswer);
  const answer = (approval: Approval) => ({ ok: true, factoryId: "films", approval, waiting: 0 }) as const;

  it("is chosen with one press, and shown at once", () => {
    pick(open(byCode(always)).expect(button("Always")).toHaveAttribute("aria-pressed", "true"), "review_after")
      .expectHas(chose(never))
      .expect(button("Never")).toHaveAttribute("aria-pressed", "true")
      .resolve(ChooseApprovalCommand, answer(chosen(never)))
      .sent(ToastProvider, toast.success({ id: "approval-films", title: "Its runs wait for nobody", description: "Films" }));
  });

  it("goes back to how it was when that is not saved", () => {
    pick(open(byCode(always)), "review_after")
      .fail(ChooseApprovalCommand, busy)
      .sent(ToastProvider, toast.error({ id: "approval-films", title: "That was not saved", description: "Busy" }))
      .expect(button("Always")).toHaveAttribute("aria-pressed", "true");
  });

  it("starts from the score that the code names, or else from the rubric's pass mark", () => {
    pick(open(chosen(always, from88)), "auto_approve").expectHas(chose(from88));
    pick(open(byCode(always)), "auto_approve").expectHas(chose({ mode: "auto_approve", minScore: null }));
    open(byCode({ mode: "auto_approve", minScore: null })).expect(score).toHaveValue("").expect(score).toHaveAttribute("placeholder", "85").expect(text("The pass mark of its rubric")).toExist();
    open(byCode(from88)).expect(score).toHaveValue("88").expect(text("The pass mark of its rubric")).toBeAbsent();
    open(byCode(always)).expect(score).toBeAbsent();
  });

  it("keeps another score once it is typed in full", () => {
    const typed = (value: string) => open(byCode(from88)).type(score, value).expectNone().change(score, value);
    typed("72").expectHas(chose({ mode: "auto_approve", minScore: 72 }));
    typed(" ").expectHas(chose({ mode: "auto_approve", minScore: null }));
    typed("88").expectNone();
    typed("120").expectNone().expect(HtmlLocator.role("alert")).toHaveText("A number from 0 to 100").expect(score).toHaveValue("120");
    typed("high").expectNone().expect(HtmlLocator.role("alert")).toExist().type(score, "9").expect(HtmlLocator.role("alert")).toBeAbsent();
  });

  it("keeps a score that is typed while the one before it is being saved", () => {
    const saves = (scene: ReturnType<typeof open>, minScore: number | null) => {
      const approval = chosen({ mode: "auto_approve", minScore }, from88);
      return scene
        .props({ factoryId: "films", name: "Films", approval, passMark: 85, waiting: 0 })
        .resolve(ChooseApprovalCommand, answer(approval))
        .sent(ToastProvider, toast.success({ id: "approval-films", title: "Its runs wait when they score too low", description: "Films" }));
    };
    const first = () => open(byCode(from88)).type(score, "72").change(score, "72");
    saves(first(), 72).expect(score).toHaveValue("72");
    saves(first().keepPending(ChooseApprovalCommand).type(score, "75"), 72).expect(score).toHaveValue("75").change(score, "75").expectHas(chose({ mode: "auto_approve", minScore: 75 }));
    // The first digit is often there before the choice that the field came with is saved.
    saves(pick(open(byCode(always)), "auto_approve").keepPending(ChooseApprovalCommand).type(score, "9"), null).expect(score).toHaveValue("9");
  });

  it("goes back to the score of before while another is being saved", () => {
    open(byCode(from88)).type(score, "72").change(score, "72").keepPending(ChooseApprovalCommand).type(score, "88").change(score, "88").expectHas(chose(from88));
  });

  it("can go back to what the factory's code says", () => {
    open(byCode(never)).expect(text("The factory's code says")).toBeAbsent();
    open(chosen(never, from88)).expect(text("The factory's code says below a score of 88.")).toExist().click(button("Go back to that")).expectHas(chose(null));
    open(chosen(always, never)).expect(text("The factory's code says never.")).toExist();
    open(chosen(never, { mode: "auto_approve", minScore: null })).expect(text("The factory's code says below a score of 85.")).toExist();
  });

  describe("those that wait already", () => {
    const letGo = LetGoOnCommand.make({ factoryIds: ["films"] }).pipe(anyAnswer);

    it("can be reviewed, and let go once the factory no longer asks", () => {
      open(byCode(always), { waiting: 1 }).expect(text("1 run waits for you")).toExist().expect(button(/go on/)).toBeAbsent()
        .click(button("Review them")).expectHas(navigatePush(WorkbenchRoute.Annotate({ search: { factory: "films", queue: "waiting" } })));
      open(chosen(never), { waiting: 57 }).expect(text("57 runs wait for you")).toExist().click(button("Let them go on")).expectHas(letGo)
        .resolve(LetGoOnCommand, { wentOn: 57, waiting: 0 })
        .sent(ToastProvider, toast.success({ id: "approval-went-on", title: "57 runs went on", description: "Their results will be on the Review page, under Finished." }));
    });

    it("are looked at one by one where a score decides", () => {
      open(byCode(from88), { waiting: 4 }).click(button("Let those that score enough go on")).expectHas(letGo)
        .resolve(LetGoOnCommand, { wentOn: 3, waiting: 1 })
        .sent(ToastProvider, toast.success({ id: "approval-went-on", title: "3 runs went on", description: "1 run still waits for you." }));
      open(byCode(from88), { waiting: 2 }).click(button("Let those that score enough go on")).resolve(LetGoOnCommand, { wentOn: 0, waiting: 2 })
        .sent(ToastProvider, toast.info({ id: "approval-went-on", title: "None of them can go on", description: "2 runs still wait for you." }));
    });

    it("stay where they are when that fails", () => {
      open(chosen(never), { waiting: 2 }).click(button("Let them go on")).fail(LetGoOnCommand, busy)
        .sent(ToastProvider, toast.error({ id: "approval-went-on", title: "The runs could not go on", description: "Busy" })).expect(button("Let them go on")).toBeDisabled(false);
    });
  });
});

describe("the page of all factories", () => {
  const waits = (run: string, factory: string): ApprovalRow => ({
    id: `appr_${run}_${factory}`, run_id: run, factory_id: factory, gate_id: "cut", mode: "needs_human_approve", status: "pending", decision: null, reviewer: null, note: null, rewind_to_stage: null, created_at: "2026-12-21T07:00:00Z", resolved_at: null, annotation_id: null,
  });
  const rubric = { id: "by-eye", name: "By eye", version: "1", pass_threshold: 85, criteria_json: "[]", updated_at: "2026-12-21T07:00:00Z" };
  const films = factoryRow("films", { name: "Films", default_rubric_id: "by-eye" });
  const slides = factoryRow("slides", { name: "Slides", approval: byCode(from88) });
  const open = (factories: ReadonlyArray<FactoryRow>, approvals: ReadonlyArray<ApprovalRow> = []) =>
    HtmlScene.start(ApprovalsPage, {}).loaded("factories", factories).loaded("rubrics", [rubric]).loaded("approvals", approvals);

  it("shows each factory with its pass mark and how many of its runs wait", () => {
    // A run can wait at two reviews at once.
    const scene = open([films, slides], [waits("run_1", "films"), { ...waits("run_1", "films"), id: "other", gate_id: "sound" }, waits("run_2", "films")]);
    expect(Scene.children(scene.view, FactoryApproval).map(({ key, props }) => ({ key, props }))).toEqual([
      { key: "films", props: { factoryId: "films", name: "Films", approval: films.approval, passMark: 85, waiting: 2 } },
      { key: "slides", props: { factoryId: "slides", name: "Slides", approval: slides.approval, passMark: null, waiting: 0 } },
    ]);
  });

  it("has no run of any factory wait after one press, and leaves alone those that don't ask", () => {
    open([films, factoryRow("notes", { approval: byCode(never) }), slides])
      .click(button("Never wait for me"))
      .expectHas(NeverWaitCommand.make({ factoryIds: ["films", "slides"] }).pipe(anyAnswer))
      .expect(button("Never wait for me")).toHaveAttribute("aria-disabled", "true")
      .resolve(NeverWaitCommand, { ok: true })
      .loaded("factories", [factoryRow("films", { approval: chosen(never) })])
      .loaded("rubrics", [rubric])
      .loaded("approvals", [])
      .sent(ToastProvider, toast.success({ id: "approvals", title: "No factory stops for you from now on" }));
    open([films]).click(button("Never wait for me")).fail(NeverWaitCommand, busy)
      .sent(ToastProvider, toast.error({ id: "approvals", title: "Not every factory was changed", description: "Busy" })).expect(button("Never wait for me")).toBeDisabled(false);
  });

  it("offers to let all runs go on that nobody is asked about any more", () => {
    const free = { approval: chosen(never) };
    open([factoryRow("films", free), slides, factoryRow("notes", free), factoryRow("clips", free)], [waits("run_1", "films"), waits("run_2", "slides"), waits("run_3", "notes")])
      .expect(text("2 runs still wait for you")).toExist()
      .click(button("Let them all go on"))
      .expectHas(LetGoOnCommand.make({ factoryIds: ["films", "notes"] }).pipe(anyAnswer))
      .resolve(LetGoOnCommand, { wentOn: 2, waiting: 0 })
      .loaded("approvals", [waits("run_2", "slides")])
      .sent(ToastProvider, toast.success({ id: "approval-went-on", title: "2 runs went on", description: "Their results will be on the Review page, under Finished." }));
  });

  it("offers neither where every run goes on already", () => {
    open([factoryRow("films", { approval: byCode(never) })]).expect(button("Never wait for me")).toBeAbsent().expect(button("Let them all go on")).toBeAbsent();
  });

  it("says when there is no factory, or they can't be read", () => {
    open([]).expect(text("There is no factory yet")).toExist();
    HtmlScene.start(ApprovalsPage, {}).loadFailed("factories", busy).loaded("rubrics", []).loaded("approvals", []).expect(text("Busy")).toExist();
  });
});
