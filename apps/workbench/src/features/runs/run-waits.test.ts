/** What a run's page says of what the run waits for, and what a person can do about it there. */
import type { ReviewFile } from "@factorify/sdk/protocol";
import { reviewProps } from "@factorify/sdk/testing";
import type { Schema } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Scene } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { openRun, reviewRun } from "../../lib/routes";
import type { SessionRow, WorkflowHierarchyData } from "../../lib/types";
import { button } from "../../testing";
import { article, busy, entry, paused, runRow, waitingRun, workflowRunData } from "../../testing/fixtures";
import { WaitingReview } from "./components/waiting-review";
import { WorkflowDetailPage } from "./workflow-detail-page";

const { attr, inside, tag, text } = Locator;
const panel = attr("data-run-waits");
const artifact = (name: string, mimeType: string) => ({ uri: `file:///media/run_1/attempt-1/${name}`, sha256: "0", mimeType, bytes: 2_500_000 });
const cut = artifact("cut.mp4", "video/mp4");

describe("a review that a run waits for", () => {
  const published = (name: string, mimeType: string): ReviewFile => ({ name, url: `/files/${name}`, mimeType, bytes: 2_500_000, step: "cut", width: 1080, height: 1920, seconds: 12 });
  const film = published("cut.mp4", "video/mp4");
  const waiting = (show?: Schema.Json) =>
    HtmlScene.start(WaitingReview, { runId: "run_1", entry: entry("approve", 3, null, { kind: "review", status: "waiting", ...(show === undefined ? {} : { show }) }) });
  const showing = (show: Schema.Json, main: ReadonlyArray<ReviewFile>) => waiting(show).loaded("subject", reviewProps({ show, main }));

  it("plays the film that is to be judged, and leads to the review of exactly that", () => {
    showing(cut, [film])
      .expect(text("Your review of the film")).toExist()
      .expect(tag("video")).toHaveAttribute("src", film.url)
      .expect(tag("figure")).toHaveCount(1)
      .click(button("Review it")).expectHas(reviewRun("run_1", "approve"));
  });

  it("has what it shows of text and values to read, and of a file its name, never where it is kept", () => {
    showing("The moon pulls the sea.", [film]).expect(text("The moon pulls the sea.")).toExist().expect(tag("video")).toBeAbsent();
    const asked = showing({ ask: "Is it warm?", script: artifact("script.pdf", "application/pdf") }, []);
    asked.expect(tag("dl")).toHaveText(/^\s*ask\s*Is it warm\?\s*script\s*script\.pdf 2\.5 MB\s*$/);
  });

  it("can be opened while what it shows is still on its way, and when that cannot be read", () => {
    waiting(cut).expect(attr("data-slot", "skeleton")).toExist().keepPending("subject").click(button("Review it")).expectHas(reviewRun("run_1", "approve"));
    waiting("The moon pulls the sea.").expect(attr("data-slot", "skeleton")).toBeAbsent();
    waiting(cut).loadFailed("subject", busy).expect(text("What there is to judge could not be read: Busy")).toExist().click(button("Review it")).expectHas(reviewRun("run_1", "approve"));
  });
});

describe("what a run waits for, on its page", () => {
  const open = (data: WorkflowHierarchyData) => HtmlScene.start(WorkflowDetailPage, { runId: data.run.id }).loaded("hierarchy", data);
  const { label } = HtmlLocator;

  it("has a way of its own to each review", () => {
    const reviews = ["cover", "cut"].map((name, index) => entry(name, index + 1, null, { kind: "review", status: "waiting" }));
    const scene = open(workflowRunData(reviews, { run: { status: "waiting-human-review" } }));
    expect(Scene.children(scene.view, WaitingReview).map(({ props }) => props)).toEqual(reviews.map((each) => ({ runId: "run_1", entry: each })));
  });

  it("opens the child run, by its title", () => {
    const child = { ...runRow({ id: "run_2", title: "Tides at night" }), children: [] };
    open({ ...waitingRun, childrenTree: [child] })
      .expect(inside(panel, text('The child run "Tides at night"'))).toExist()
      .click(inside(panel, button("Open the child run"))).expectHas(openRun("run_2"));
  });

  it("opens the form for the signal that is waited for, and keeps what was typed for it", () => {
    const signals = ["go", "stop"].map((name, index) => entry(name, index + 1, null, { kind: "signal", status: "waiting" }));
    const send = Locator.make("the button of the second signal", (root) => Locator.all(root, button("Send the signal")).slice(1));
    const told = label("What to tell the run, as JSON");
    const typed = open(workflowRunData(signals, { run: { status: "sleeping" } })).click(send).expect(label("Signal")).toHaveValue("stop").type(told, '{"why":"late"}');
    typed.click(button("Cancel")).click(send).expect(told).toHaveValue('{"why":"late"}');
  });

  it("says what keeps a queued run from starting, with the command to type", () => {
    open(workflowRunData([], { run: { status: "queued" }, findings: [paused] }))
      .expect(panel).toHaveText(/What is in its way.*Its queue "default" is paused\..*Resume it:.*pnpm factorify cp queues\.resume --queueId default/)
      .expect(inside(panel, tag("code"))).toHaveText("pnpm factorify cp queues.resume --queueId default")
      .expect(button("Copy the command")).toExist();
  });

  // Three buttons of the page's top once stood out as much as the one that the run waits for.
  it("has the only button that stands out, and the only way to a review", () => {
    const at = "2026-12-21T07:00:00Z";
    const session: SessionRow = {
      session_id: "ses_1", run_id: "run_1", stage_id: "draft-1", protocol: "acp", provider_id: "claude", native_session_id: "", workspace_path: null, parent_session_id: null, forked_from_turn: null, status: "active", created_at: at, updated_at: at,
    };
    const scene = open({ ...waitingRun, sessions: [session] });
    scene.expect(button("Agent conversations")).toExist().expect(attr("class", /\bbg-primary\b/)).toBeAbsent().expect(button("Review")).toBeAbsent();
    open(workflowRunData(article, { run: { status: "passed" } })).click(button("Review")).expectHas(reviewRun("run_1"));
  });

  it("is nothing for a run that is under way or over", () => {
    open(workflowRunData(article.slice(0, 2))).expect(panel).toBeAbsent();
    open(workflowRunData(article, { run: { status: "passed" } })).expect(panel).toBeAbsent();
  });
});

describe("the entry of a review", () => {
  const review = attr("data-entry", "approve@10");
  const asking = (status: string) => ({ ...waitingRun, ...workflowRunData(article.map((each) => (each.name === "approve" ? { ...each, show: cut } : each)), { run: { status } }) });
  const opened = (status: string) => HtmlScene.start(WorkflowDetailPage, { runId: "run_1" }).loaded("hierarchy", asking(status)).click(review);

  it("leads to that review while it can be answered, and links what it shows by its name", () => {
    opened("waiting-human-review")
      .expect(attr("href", "/v1/artifacts/run_1/cut.mp4")).toHaveText("cut.mp4").expect(text("file://")).toBeAbsent()
      .click(button("Review it")).expectHas(reviewRun("run_1", "approve"));
    for (const status of ["queued", "running", "cancelled"]) opened(status).expect(button("Review it")).toBeAbsent().expect(text("cut.mp4")).toExist();
  });
});
