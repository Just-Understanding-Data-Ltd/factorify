/** Reviewing runs: the page of each, going through them, and the settings of a factory's page. */
import { ReviewEvents, standardPage } from "@factorify/sdk/review";
import { reviewProps, type TestReview } from "@factorify/sdk/testing";
import { Cause } from "effect";
import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Scene } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { ReviewSettingsForm, ReviewSettingsFormEvents } from "./components/review-settings-form";
import { RunReview, RunReviewEvents } from "./components/run-review";
import { toast, ToastProvider } from "../../components/ui/sonner";
import type { RunsPageData } from "../../lib/types";
import { reviewPages } from "./review-pages";
import { ReviewQueuePage } from "./review-queue-page";
import { ResetReviewSettingsCommand, SaveReviewSettingsCommand, SubmitReviewCommand } from "./queries";
import { navigatePush, navigateReplace, openRun, WorkbenchRoute } from "../../lib/routes";
import { UploadAttachmentsCommand } from "../runs/queries";
import { anyAnswer, button, choice, escaped } from "../../testing";
import { busy, factoryRow, runRow, workspaceRow } from "../../testing/fixtures";

const { text } = Locator;

describe("a run under review", () => {
  const open = (over: TestReview = {}, props: { readonly others?: ReadonlyArray<string>; readonly entry?: string } = {}) =>
    HtmlScene.start(RunReview, { runId: "run_1", place: "1 of 2", others: ["run_2"], ...props }).loaded("subject", reviewProps(over));
  const page = standardPage.component;
  const answered = { runId: "run_1", factoryId: "factory" };
  /** The control plane has the answer, and the run has been read again since. */
  const saved = (scene: ReturnType<typeof open>, over: TestReview = {}) => scene.resolve(SubmitReviewCommand, { ok: true }).loaded("subject", reviewProps(over));

  it("says which run it is, and where it stands", () => {
    open({ run: { title: "Tides" } }).expect(Locator.tag("header")).toHaveText(/Tides.*factory.*1 of 2/).click(button("Open the run")).expectHas(openRun("run_1"));
  });

  it("says which workspace the run belongs to, and nothing of it when it belongs to none", () => {
    const badge = Locator.attr("title", "The workspace it belongs to");
    open({ run: { title: "Tides", workspaceId: "north" } }).expect(Locator.inside(Locator.tag("header"), badge)).toHaveText("Workspace north");
    open({ run: { title: "Tides" } }).expect(badge).toBeAbsent();
  });

  it("answers the review that waits with all that was said, then goes on to the next run", () => {
    const said = { note: "Lovely", tags: ["great"], data: { likeness: 4 } };
    const scene = open({ run: { title: "Tides" } })
      .childEmit(page, "0", ReviewEvents.Approved(said))
      .expectHas(SubmitReviewCommand.make({ ...answered, approvalId: "appr_1", verdict: "good", ...said }).pipe(anyAnswer));
    saved(scene, { run: { title: "Tides" }, review: null })
      .sent(ToastProvider, toast.success({ id: "review-run_1", title: "Approved", description: "Tides" }))
      .emitted(RunReviewEvents.WentOn({ runId: "run_2" }));
  });

  it("sends the run back to the step that the reviewer chose", () => {
    open()
      .childEmit(page, "0", ReviewEvents.SentBack({ to: "script", note: "Shorter" }))
      .expectHas(SubmitReviewCommand.make({ ...answered, approvalId: "appr_1", verdict: "rewind", to: "script", note: "Shorter" }).pipe(anyAnswer));
  });

  it("gives a run that has ended a verdict of its own", () => {
    const ended = { review: null, run: { status: "passed", ended: true } };
    const scene = open(ended, { others: [] })
      .childEmit(page, "0", ReviewEvents.Rejected({}))
      .expectHas(SubmitReviewCommand.make({ ...answered, approvalId: null, verdict: "bad" }).pipe(anyAnswer));
    saved(scene, ended)
      .sent(ToastProvider, toast.success({ id: "review-run_1", title: "Rejected", description: "A run" }));
  });

  it("stays with the run after a note, on a fresh page", () => {
    saved(open().childEmit(page, "0", ReviewEvents.Noted({ note: "Look at the hands" })))
      .sent(ToastProvider, toast.success({ id: "review-run_1", title: "Saved", description: "A run" }))
      .childEmit(page, "1", ReviewEvents.Skipped())
      .emitted(RunReviewEvents.WentOn({ runId: "run_2" }));
  });

  it("stays with the run after a verdict when the factory's page does not go on by itself", () => {
    saved(open({ settings: { autoAdvance: false } }).childEmit(page, "0", ReviewEvents.Approved({})))
      .sent(ToastProvider, toast.success({ id: "review-run_1", title: "Approved", description: "A run" }))
      .resolve(HtmlCommand.Focus, { found: true })
      .childEmit(page, "1", ReviewEvents.Skipped())
      .emitted(RunReviewEvents.WentOn({ runId: "run_2" }));
  });

  it("sends an answer once, however often it is given", () => {
    const { pending } = open().childEmit(page, "0", ReviewEvents.Approved({})).keepPending(SubmitReviewCommand).childEmit(page, "0", ReviewEvents.Approved({}));
    expect(pending).toHaveLength(1);
  });

  it("keeps what the reviewer filled in when the answer is not saved", () => {
    open()
      .childEmit(page, "0", ReviewEvents.Approved({}))
      .fail(SubmitReviewCommand, busy)
      .sent(ToastProvider, toast.error({ id: "review-err", title: "Your answer was not saved", description: "Busy" }))
      .childEmit(page, "0", ReviewEvents.Approved({}))
      .expectHas(SubmitReviewCommand.make({ ...answered, approvalId: "appr_1", verdict: "good" }).pipe(anyAnswer));
  });

  it("says so when there is no other run to go on to", () => {
    open({}, { others: [] }).childEmit(page, "0", ReviewEvents.Skipped()).sent(ToastProvider, toast.info({ id: "review-next", title: "There is no other run to go on to" }));
  });

  describe("with pictures and films to show what is meant", () => {
    const picture = new File(["hands"], "hands.png", { type: "image/png" });
    const stored = { artifactId: "art_1", mimeType: "image/png", filename: "hands.png", mediaUrl: "/v1/artifacts/run_1/hands.png", bytes: 2048, sha256: "sha" };
    const hands = { artifactId: "art_1", name: "hands.png", mimeType: "image/png", url: "/v1/artifacts/run_1/hands.png", bytes: 2048, sha256: "sha" };
    const upload = UploadAttachmentsCommand.make({ runId: "run_1", files: [picture] }).pipe(anyAnswer);
    const attached = () => open().childEmit(page, "0", ReviewEvents.Attached({ files: [picture] }));

    it("uploads them to the run, and takes no answer and no more files until they are there", () => {
      const { pending } = attached().expectHas(upload).keepPending(UploadAttachmentsCommand)
        .childEmit(page, "0", ReviewEvents.Approved({}))
        .childEmit(page, "0", ReviewEvents.Attached({ files: [picture] }));
      expect(pending).toHaveLength(1);
      // Going on to the next run is no answer.
      attached().keepPending(UploadAttachmentsCommand).childEmit(page, "0", ReviewEvents.Skipped()).emitted(RunReviewEvents.WentOn({ runId: "run_2" }));
    });

    it("sends them with the answer, as the page gives it", () => {
      attached().resolve(UploadAttachmentsCommand, [stored])
        .childEmit(page, "0", ReviewEvents.SentBack({ to: "script", attachments: [hands] }))
        .expectHas(SubmitReviewCommand.make({ ...answered, approvalId: "appr_1", verdict: "rewind", to: "script", attachments: [hands] }).pipe(anyAnswer));
    });

    it("says why when they could not be uploaded, and takes an answer again", () => {
      attached().fail(UploadAttachmentsCommand, busy)
        .sent(ToastProvider, toast.error({ id: "review-err", title: "The files were not attached", description: "Busy" }))
        .childEmit(page, "0", ReviewEvents.Approved({}))
        .expectHas(SubmitReviewCommand.make({ ...answered, approvalId: "appr_1", verdict: "good" }).pipe(anyAnswer));
    });
  });

  describe("whose review brings a surface of its own", () => {
    const board = { name: "board.html", url: "/v1/artifacts/run_1/board.html", mimeType: "text/html", bytes: 64, step: null, width: null, height: null, seconds: null };
    const own = reviewPages.find(({ name }) => name === "example-editorial")?.component;
    if (own === undefined) throw new Error("The example has no review page");

    it("is on the standard page, which draws it, also in a factory with a page of its own", () => {
      open({ run: { factoryId: "example-editorial" }, surface: { html: "<h1>Hi</h1>" } }).childEmit(page, "0", ReviewEvents.Skipped()).emitted(RunReviewEvents.WentOn({ runId: "run_2" }));
    });

    it("is on the page its workflow names, when it names one", () => {
      open({ run: { factoryId: "letters" }, page: "example-editorial", surface: { html: "<h1>Hi</h1>" } }).childEmit(own, "0", ReviewEvents.Skipped()).emitted(RunReviewEvents.WentOn({ runId: "run_2" }));
    });

    it("reads a surface that is a file of the run by the address the file is served at, and no other file", () => {
      const asksFor = (over: TestReview) => open(over).current.queryInfo().find(({ name }) => name === "surface")?.args;
      expect(asksFor({ surface: { file: "board.html" }, files: [board] })).toEqual({ url: "/v1/artifacts/run_1/board.html" });
      expect(asksFor({ surface: { file: "file:///media/run_1/attempt-2/board.html" }, files: [board] })).toEqual({ url: "/v1/artifacts/run_1/board.html" });
      for (const none of [{ surface: { file: "other.html" }, files: [board] }, { surface: { html: "<h1>Hi</h1>" }, files: [board] }, { files: [board] }]) expect(asksFor(none)).toBeUndefined();
    });
  });

  describe("that was opened for one of its reviews", () => {
    const cut = { review: { approvalId: "appr_2", name: "cut" } };
    const opened = (over: TestReview = cut, others: ReadonlyArray<string> = []) => open(over, { entry: "cut", others });

    it("says which one it is, and answers that one", () => {
      const scene = opened(cut, ["run_2"]).expect(Locator.tag("header")).toHaveText(/A run.*cut/).childEmit(page, "0", ReviewEvents.Approved({}));
      scene.expectHas(SubmitReviewCommand.make({ ...answered, approvalId: "appr_2", verdict: "good" }).pipe(anyAnswer));
      saved(scene, { review: null }).emitted(RunReviewEvents.WentOn({ runId: "run_2" }));
    });

    it("leads back to the run when there is no other to go on to", () => {
      saved(opened().childEmit(page, "0", ReviewEvents.Approved({})), { review: null })
        .sent(ToastProvider, toast.success({ id: "review-run_1", title: "Approved", description: "A run" }))
        .expectHas(openRun("run_1"));
      saved(opened({ ...cut, settings: { autoAdvance: false } }, ["run_2"]).childEmit(page, "0", ReviewEvents.Rejected({})), { review: null }).expectHas(openRun("run_1"));
      opened().childEmit(page, "0", ReviewEvents.Skipped()).expectHas(openRun("run_1"));
    });

    it("stays on it after a note, which answers nothing", () => {
      saved(opened().childEmit(page, "0", ReviewEvents.Noted({ note: "Look at the hands" })), cut)
        .sent(ToastProvider, toast.success({ id: "review-run_1", title: "Saved", description: "A run" }))
        .expectNone()
        .childEmit(page, "1", ReviewEvents.Approved({}));
    });

    it("shows this run by itself, also where its factory has two compared", () => {
      opened({ ...cut, settings: { mode: "blind-comparison" }, compareWith: "run_2" }).expectNone().childEmit(page, "0", ReviewEvents.Skipped());
    });

    it("says so when that review no longer waits", () => {
      const gone = "This review no longer waits";
      opened().expect(text(gone)).toBeAbsent();
      opened({ review: null }).expect(text(gone)).toExist();
      open({ review: null }).expect(text(gone)).toBeAbsent();
    });
  });

  describe("whose work was made again while the reviewer was on it", () => {
    const waiting = (name: string, approvalId: string, show: string): TestReview => ({ review: { approvalId, name, steps: ["draft"] }, show });
    const first = waiting("script", "appr_1", "The first draft");
    const second = waiting("script", "appr_2", "The second draft");
    const again = text("This work was made again since you opened it");
    const shown = (scene: ReturnType<typeof open>) => expect(Scene.children(scene.view, page));
    const madeAgain = () => open(first).loaded("subject", reviewProps(second));

    it("says so, and leaves what they are writing about where it is until they ask for the new version", () => {
      const scene = madeAgain().expect(again).toExist();
      shown(scene).toMatchObject([{ key: "0", props: { show: "The first draft" } }]);
      const now = scene.click(button("Show the new version")).resolve(HtmlCommand.Focus, { found: true }).expect(again).toBeAbsent();
      // By its key it is the same page, with the note that they wrote.
      shown(now).toMatchObject([{ key: "0", props: { show: "The second draft" } }]);
      now.childEmit(page, "0", ReviewEvents.Approved({ note: "Good" })).expectHas(SubmitReviewCommand.make({ ...answered, approvalId: "appr_2", verdict: "good", note: "Good" }).pipe(anyAnswer));
    });

    it("can't be decided before they have seen it, whatever page it is on, but can be passed by", () => {
      const told = toast.info({ id: "review-err", title: "Look at the new version first", description: "This run has gone on since you opened it, so nothing was decided." });
      for (const said of [ReviewEvents.Approved({}), ReviewEvents.Rejected({}), ReviewEvents.SentBack({ note: "Shorter" })]) madeAgain().childEmit(page, "0", said).sent(ToastProvider, told).expectNone();
      madeAgain().childEmit(page, "0", ReviewEvents.Skipped()).emitted(RunReviewEvents.WentOn({ runId: "run_2" }));
    });

    it("still says so after a note, which decides nothing", () => {
      const scene = madeAgain().childEmit(page, "0", ReviewEvents.Noted({ note: "Look at the hands" }));
      shown(saved(scene, second).sent(ToastProvider, toast.success({ id: "review-run_1", title: "Saved", description: "A run" })).expect(again).toExist()).toMatchObject([{ key: "1", props: { show: "The first draft" } }]);
    });

    it("says so also when they saw it being made, and which review it is when that is another one", () => {
      const between = open(first).loaded("subject", reviewProps({ review: null })).expect(again).toBeAbsent();
      between.loaded("subject", reviewProps(second)).expect(again).toExist();
      between.loaded("subject", reviewProps(waiting("cut", "appr_2", "The film"))).expect(again).toBeAbsent().expect(text("Another review of this run waits now")).toExist().childEmit(page, "0", ReviewEvents.Skipped()).emitted(RunReviewEvents.WentOn({ runId: "run_2" }));
    });

    it("says nothing after an answer given here: the page starts afresh with what waits then", () => {
      const scene = saved(open({ ...first, settings: { autoAdvance: false } }).childEmit(page, "0", ReviewEvents.SentBack({ note: "Shorter" })), second)
        .sent(ToastProvider, toast.success({ id: "review-run_1", title: "Sent back", description: "A run" })).expect(again).toBeAbsent();
      shown(scene).toMatchObject([{ key: "1", props: { show: "The second draft" } }]);
    });
  });

  // The page would have closed, with all that the reviewer had filled in, each time the control plane started again.
  it("keeps the page when the run can't be read again", () => {
    open().loadFailed("subject", busy).expect(text("This may be out of date")).toExist().childEmit(page, "0", ReviewEvents.Skipped()).emitted(RunReviewEvents.WentOn({ runId: "run_2" }));
  });

  it("says why when the run can't be read at all", () => {
    HtmlScene.start(RunReview, { runId: "run_1", place: "", others: [] }).loadFailed("subject", busy).expect(text("Busy")).toExist();
  });

  describe("of a factory with a page of its own", () => {
    const own = reviewPages.find(({ name }) => name === "example-editorial")?.component;
    if (own === undefined) throw new Error("The example has no review page");
    const openOwn = () => open({ run: { factoryId: "example-editorial" } });

    it("is reviewed on that page", () => {
      openOwn().childEmit(own, "0", ReviewEvents.Approved({ data: { clarity: 5 } }))
        .expectHas(SubmitReviewCommand.make({ runId: "run_1", factoryId: "example-editorial", approvalId: "appr_1", verdict: "good", data: { clarity: 5 } }).pipe(anyAnswer));
    });

    it("is reviewed on the standard page when that one fails, and says which file is to blame", () => {
      openOwn().childFailure(own, "0", Cause.die(new Error("No such field")))
        .expect(text("This is the standard review page")).toExist()
        .expect(HtmlLocator.role("alert")).toHaveText(/verticals\/example\/review\/example-editorial\.ts can't be shown: .*No such field/)
        .childEmit(page, "0", ReviewEvents.Approved({}))
        .expectHas(SubmitReviewCommand.make({ runId: "run_1", factoryId: "example-editorial", approvalId: "appr_1", verdict: "good" }).pipe(anyAnswer));
    });
  });

  it("is reviewed on the standard page, and says so, when its workflow asks for one that is not there", () => {
    open({ page: "talking-head" }).expect(HtmlLocator.role("alert")).toHaveText(/review\/talking-head\.ts/).childEmit(page, "0", ReviewEvents.Skipped()).emitted(RunReviewEvents.WentOn({ runId: "run_2" }));
  });
});

describe("the settings of a factory's page", () => {
  const settings = { mode: "single", quickTags: ["too long"], autoPlay: true, autoAdvance: true } as const;
  const open = (page: string | null = null) => HtmlScene.start(ReviewSettingsForm, { factoryId: "films", settings, page });

  it("are saved as they were changed, and the form closes", () => {
    const changed = { factoryId: "films", settings: { mode: "blind-comparison", quickTags: ["too long", "great hook"], autoPlay: true, autoAdvance: false } } as const;
    open()
      .change(choice("blind-comparison"), "blind-comparison")
      .change(HtmlLocator.label("Go on to the next run after an answer"), { checked: false })
      .type(HtmlLocator.label("Tags to add with one click"), " too long, great hook,, too long ")
      .click(button("Save"))
      .expectHas(SaveReviewSettingsCommand.make(changed).pipe(anyAnswer))
      .resolve(SaveReviewSettingsCommand, { ok: true, ...changed })
      .emitted(ReviewSettingsFormEvents.Closed());
  });

  it("are left as they were by closing the form, which stays while they are being saved", () => {
    open().click(button("Cancel")).emitted(ReviewSettingsFormEvents.Closed());
    open().click(button("Save")).keepPending(SaveReviewSettingsCommand).expect(button("Saving...")).toHaveAttribute("aria-disabled", "true")
      .childEmit(...escaped).fail(SaveReviewSettingsCommand, busy).expect(HtmlLocator.role("alert")).toHaveText("They were not saved. Busy").childEmit(...escaped).emitted(ReviewSettingsFormEvents.Closed());
  });

  it("can be given back to the factory, and stay open when that fails", () => {
    open().click(button("Back to the factory's own")).expectHas(ResetReviewSettingsCommand.make({ factoryId: "films" }).pipe(anyAnswer)).fail(ResetReviewSettingsCommand, busy)
      .expect(HtmlLocator.role("alert")).toHaveText("They were not saved. Busy").expect(button("Save")).toBeDisabled(false);
  });

  it("say which file the page is, or where to write one", () => {
    open("verticals/films/review/films.ts").expect(text("verticals/films/review/films.ts")).toExist();
    open().expect(text("verticals/<name>/review/films.ts")).toExist();
  });
});

describe("going through the runs to review", () => {
  const list = (ids: ReadonlyArray<string>, totalCount = ids.length): RunsPageData => ({ runs: ids.map((id) => runRow({ id })), totalCount, hasMore: false, nextCursor: null });
  const none = list([]);
  const { Annotate, AnnotateRun } = WorkbenchRoute;
  const open = (props: { readonly runId?: string; readonly entry?: string; readonly factory?: string; readonly workspace?: string; readonly queue?: string; readonly order?: string }, waiting = none, unjudged = none) =>
    HtmlScene.start(ReviewQueuePage, props).loaded("factories", [factoryRow("films")]).loaded("workspaces", []).loaded("waiting", waiting).loaded("unjudged", unjudged);
  const shown = (scene: ReturnType<typeof open>) => Scene.children(scene.view, RunReview).map(({ key, props }) => ({ key, props }));

  it("opens on the first run that waits, and stays there when another joins the list", () => {
    open({ factory: "films" }, list(["a", "b"])).expectHas(navigateReplace(AnnotateRun({ params: { runId: "a" }, search: { factory: "films" } })));
    expect(shown(open({ runId: "a" }, list(["new", "a", "b"])))).toEqual([{ key: "a", props: { runId: "a", place: "2 of 3", others: ["b", "new"] } }]);
  });

  it("opens on the first run again when the list is opened anew, but never on one of another list", () => {
    const from = (runId: string) => open({ runId, factory: "films" }, list(["a", "b"]));
    from("b").props({ factory: "films" }).expectExact(navigateReplace(AnnotateRun({ params: { runId: "a" }, search: { factory: "films" } })));
    from("b").props({ factory: "slides" }).expectNone();
    from("b").props({ factory: "films", queue: "unjudged" }).expectNone();
    from("b").props({ factory: "films", order: "best" }).expectNone();
  });

  it("goes on in the same list, and from its last run to its first", () => {
    const scene = open({ runId: "b", queue: "unjudged", factory: "films" }, none, list(["a", "b"], 122));
    expect(shown(scene)).toEqual([{ key: "b", props: { runId: "b", place: "2 of 122", others: ["a"] } }]);
    scene.childEmit(RunReview, "b", RunReviewEvents.WentOn({ runId: "a" })).expectHas(navigatePush(AnnotateRun({ params: { runId: "a" }, search: { factory: "films", queue: "unjudged" } })));
    open({ runId: "a", order: "best" }, list(["a", "b"])).childEmit(RunReview, "a", RunReviewEvents.WentOn({ runId: "b" })).expectHas(navigatePush(AnnotateRun({ params: { runId: "b" }, search: { order: "best" } })));
  });

  it("goes on from where a run stood that has left the list, and comes to those before it last, after the new ones", () => {
    const scene = open({ runId: "c" }, list(["a", "b", "c", "d", "e"])).loaded("waiting", list(["new", "a", "b", "d", "e"]));
    expect(shown(scene)).toMatchObject([{ props: { place: "5 to review", others: ["d", "e", "new", "a", "b"] } }]);
    expect(shown(scene.props({ runId: "d" }).loaded("waiting", list(["new", "a", "b", "e"])))).toMatchObject([{ props: { others: ["e", "new", "a", "b"] } }]);
  });

  it("opens a run for the review that is asked for, and goes on to the next run without it", () => {
    const scene = open({ runId: "a", entry: "cut", factory: "films" }, list(["a", "b"]));
    expect(shown(scene)).toEqual([{ key: "a cut", props: { runId: "a", entry: "cut", place: "1 of 2", others: ["b"] } }]);
    scene.childEmit(RunReview, "a cut", RunReviewEvents.WentOn({ runId: "b" })).expectHas(navigatePush(AnnotateRun({ params: { runId: "b" }, search: { factory: "films" } })));
  });

  it("has no next run for the only one, and the first of the list for one that is not in it", () => {
    expect(shown(open({ runId: "a" }, list(["a"])))).toMatchObject([{ props: { place: "1 of 1", others: [] } }]);
    expect(shown(open({ runId: "x" }, list(["a"])))).toMatchObject([{ props: { place: "1 to review", others: ["a"] } }]);
    expect(shown(open({ runId: "x" }))).toMatchObject([{ props: { place: "", others: [] } }]);
  });

  it("goes to the finished runs when nothing waits", () => {
    open({ factory: "films" }, none, list(["a"], 94)).expectHas(navigateReplace(Annotate({ search: { factory: "films", queue: "unjudged" } })));
    open({}, list(["a"]), list(["b"])).expectHas(navigateReplace(AnnotateRun({ params: { runId: "a" }, search: {} })));
    open({}).expectNone().expect(text("Nothing waits for you")).toExist();
  });

  it("stays on the list that was asked for, and offers the other when it is empty", () => {
    open({ queue: "waiting" }, none, list(["a"], 94)).expectNone().expect(text("Nothing waits for you")).toExist().expect(button("Finished (94)")).toHaveCount(2);
    open({ queue: "unjudged" }).expectNone().expect(text("Every finished run has been judged")).toExist();
  });

  it("leads to the factories whose runs wait", () => {
    open({ runId: "a" }, list(["a"])).click(button("When runs wait")).expectHas(navigatePush(WorkbenchRoute.Approvals()));
  });

  it("changes list, factory and order from the start of the list", () => {
    open({ runId: "a", factory: "films" }, list(["a"])).click(button("Finished (0)")).expectHas(navigatePush(Annotate({ search: { factory: "films", queue: "unjudged" } })));
    open({ runId: "a" }, list(["a"])).change(choice("films"), "films").expectHas(navigatePush(Annotate({ search: { factory: "films" } })));
    open({ runId: "a", factory: "films" }, list(["a"])).change(choice("best"), "best").expectHas(navigatePush(Annotate({ search: { factory: "films", order: "best" } })));
    open({ runId: "a", order: "best" }, list(["a"])).change(choice("best"), "").expectHas(navigatePush(Annotate({ search: {} })));
  });

  describe("of one workspace", () => {
    const workspaces = [workspaceRow("north", { waitingForPerson: 2 }), workspaceRow("south")];
    const filter = Locator.attr("aria-label", "Workspace");
    const within = (props: Parameters<typeof open>[0], waiting = none, unjudged = none) => open(props, waiting, unjudged).loaded("workspaces", workspaces);
    const asked = (props: Parameters<typeof open>[0]) => {
      const { queryInfo } = open(props);
      return ["waiting", "unjudged"].map((name) => queryInfo.find((query) => query.name === name)?.args);
    };

    it("asks for the runs of that workspace only, in the list that is gone through and in the other", () => {
      expect(asked({ workspace: "north", factory: "films" })).toEqual([
        { bucket: "human-approval", factoryId: "films", workspaceId: "north", limit: 100 },
        { bucket: "unjudged", factoryId: "films", workspaceId: "north", limit: 1 },
      ]);
      expect(asked({ workspace: "south", queue: "unjudged", order: "best" })).toEqual([
        { bucket: "human-approval", workspaceId: "south", order: "best", limit: 1 },
        { bucket: "unjudged", workspaceId: "south", order: "best", limit: 100 },
      ]);
      expect(asked({})).toEqual([{ bucket: "human-approval", limit: 100 }, { bucket: "unjudged", limit: 1 }]);
    });

    it("offers the workspaces that runs belong to, beside the factories, and says which one is on", () => {
      within({ runId: "a" }, list(["a"]))
        .expect(filter).toHaveValue("")
        .expect(Locator.inside(filter, Locator.tag("option"))).toHaveCount(3)
        .expect(Locator.inside(filter, Locator.attr("value", ""))).toHaveText("All workspaces")
        .expect(Locator.inside(filter, Locator.attr("value", "south"))).toHaveText("south");
      within({ runId: "a", workspace: "north" }, list(["a"])).expect(filter).toHaveValue("north");
    });

    it("is not offered where no run belongs to a workspace, unless the address names one all the same", () => {
      open({ runId: "a" }, list(["a"])).expect(filter).toBeAbsent();
      HtmlScene.start(ReviewQueuePage, { runId: "a" }).loaded("factories", []).loadFailed("workspaces", busy).loaded("waiting", list(["a"])).loaded("unjudged", none).expect(filter).toBeAbsent();
      // One that has no run any more can still be taken off.
      open({ workspace: "gone" }).expect(filter).toHaveValue("gone").change(filter, "").expectHas(navigatePush(Annotate({ search: {} })));
    });

    it("changes the workspace from the start of the list, and keeps the other filters", () => {
      within({ runId: "a", factory: "films", order: "best" }, list(["a"])).change(filter, "north").expectHas(navigatePush(Annotate({ search: { factory: "films", workspace: "north", order: "best" } })));
      within({ runId: "a", workspace: "north", queue: "unjudged" }, none, list(["a"])).change(filter, "south").expectHas(navigatePush(Annotate({ search: { workspace: "south", queue: "unjudged" } })));
      within({ runId: "a", workspace: "north", order: "best" }, list(["a"])).change(filter, "").expectHas(navigatePush(Annotate({ search: { order: "best" } })));
    });

    it("stays on while the reviewer goes through the list, changes list or factory, and comes back to the first run", () => {
      within({ workspace: "north" }, list(["a", "b"])).expectHas(navigateReplace(AnnotateRun({ params: { runId: "a" }, search: { workspace: "north" } })));
      within({ runId: "a", workspace: "north" }, list(["a", "b"])).childEmit(RunReview, "a", RunReviewEvents.WentOn({ runId: "b" })).expectHas(navigatePush(AnnotateRun({ params: { runId: "b" }, search: { workspace: "north" } })));
      within({ runId: "a", workspace: "north" }, list(["a"])).click(button("Finished (0)")).expectHas(navigatePush(Annotate({ search: { workspace: "north", queue: "unjudged" } })));
      within({ runId: "a", workspace: "north" }, list(["a"])).change(choice("films"), "films").expectHas(navigatePush(Annotate({ search: { factory: "films", workspace: "north" } })));
      within({ workspace: "north" }, none, list(["a"], 94)).expectHas(navigateReplace(Annotate({ search: { workspace: "north", queue: "unjudged" } })));
    });

    it("never opens a run of the list of another workspace while its own is read", () => {
      const from = (runId: string) => within({ runId, workspace: "north" }, list(["a", "b"]));
      from("b").props({ workspace: "north" }).expectExact(navigateReplace(AnnotateRun({ params: { runId: "a" }, search: { workspace: "north" } })));
      from("b").props({ workspace: "south" }).expectNone();
      from("b").props({}).expectNone();
    });
  });

  it("shows the run it was opened for even when the list can't be read", () => {
    const scene = HtmlScene.start(ReviewQueuePage, { runId: "a" }).loaded("factories", []).loaded("workspaces", []).loadFailed("waiting", busy).loadFailed("unjudged", busy);
    expect(shown(scene)).toMatchObject([{ key: "a", props: { place: "", others: [] } }]);
  });
});
