import { PROPOSAL_FACTORY_ID, SUPERVISOR_FACTORY_ID } from "@factorify/application/control-plane/schemas";
import type { AskedAgent } from "@factorify/sdk/protocol";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Dialog, DialogEvents, type DialogDismissReason, Menu, MenuEvents } from "effect/ui/kit";
import { Locator, Scene } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { toast, ToastProvider } from "../../../components/ui/sonner";
import { WorkbenchApiError } from "../../../lib/errors";
import { refresh } from "../../../lib/queries";
import { factoryPage, navigatePush, navigateReplace, WorkbenchRoute } from "../../../lib/routes";
import type { AgentStreamItemRow, ApprovalRow, SessionRow, WorkflowHierarchyData } from "../../../lib/types";
import { anyAnswer, button } from "../../../testing";
import { answered, asked, at, did, session } from "../../../testing/conversation";
import { entry, olderRunData, providerView, workflowRunData } from "../../../testing/fixtures";
import { SubmitReviewCommand } from "../../review/queries";
import { WorkflowDetailPage } from "../workflow-detail-page";
import { AgentConversation, AgentConversationEvents } from "./agent-conversation";
import { AgentThread } from "./agent-thread";
import { ComposerEvents, ConversationComposer } from "./conversation-composer";

const { attr, inside, text } = Locator;
const { role } = HtmlLocator;

const drawer = role("dialog");
const title = role("heading", { level: 2 });
const meter = role("meter", { name: "Context used" });
const OPUS: ReadonlyArray<AskedAgent> = [{ instanceId: "claude", model: "opus", reasoning: "high" }];
const ran = (status: string, sessions: ReadonlyArray<SessionRow>, over: Partial<WorkflowHierarchyData> = {}): WorkflowHierarchyData => ({
  ...workflowRunData([entry("draft", 1, 100, { agents: OPUS })], { run: { status } }),
  sessions,
  ...over,
});
const providers = [providerView("claude", { offered: { models: [{ id: "opus", label: "Opus 4.5" }], fallbackOptions: [], reportedAt: at(0), workerId: "studio-1" } })];

const busy = new WorkbenchApiError({ status: 503, message: "Busy", path: "/v1" });

const open = (data: WorkflowHierarchyData, props: { readonly stageId?: string; readonly sessionId?: string | null } = {}) =>
  HtmlScene.start(AgentConversation, { runId: "run_1", stageId: "draft", sessionId: null, ...props })
    .loaded("run", data)
    .loaded("providers", providers)
    .loaded("conversation", { messages: [asked("Write a draft", 0), answered("Here it is", 9)], items: [did("token_usage", 9, 9, { used_tokens: 92_000, max_tokens: 200_000 })] });

describe("the head of a conversation", () => {
  it("names the step, the agent with its logo and model, and how it stands", () => {
    open(ran("passed", [session("s1")]))
      .expect(drawer).toHaveAccessibleName("draft")
      .expect(attr("data-provider-logo", "claude")).toExist()
      .expect(text("Claude Code, Opus 4.5, high reasoning")).toExist()
      .expect(attr("data-conversation-state")).toHaveText("Done")
      .expect(button(/conversations of this run/)).toBeAbsent();
  });

  it("says whether the agent works, waits, or was stopped, which its run knows", () => {
    const state = (status: string) => open(ran(status, [session("s1", { status: "active" })])).expect(attr("data-conversation-state"));
    state("running").toHaveText("Working");
    state("queued").toHaveText("Waiting for a worker");
    state("failed").toHaveText("Stopped");
  });

  it("says so when no agent has worked on the step", () => {
    open(ran("passed", [])).expect(title).toHaveText("draft").expect(text("No agent has worked on this step yet")).toExist().expect(attr("data-conversation-state")).toBeAbsent();
  });
});

describe("the other conversations of the run", () => {
  const copied = [
    session("s1"),
    session("s2", { parent_session_id: "s1", forked_from_turn: 1, created_at: at(20), protocol: "codex-app-server", provider_id: "codex" }),
    session("s3", { stage_id: "judge", created_at: at(40), status: "failed" }),
  ];

  it("are in a menu, by names that a person understands", () => {
    const menu = open(ran("failed", copied), { sessionId: "s1" })
      .expect(title).toHaveText("draft Original")
      .expect(button("All 3 conversations of this run")).toHaveText(/3 conversations/)
      .childEmit(Menu, MenuEvents.RequestedOpen({ reason: "trigger-press", triggerId: null }));
    expect(menu.all(role("menuitemradio")).map(Locator.textOf)).toEqual(["draft OriginalDone", "draft Copy 1Done", "judgeFailed"]);
    menu.expect(role("menuitemradio", { checked: true })).toHaveText(/^draft Original/);
  });

  it("are gone on to from there", () => {
    open(ran("failed", copied), { sessionId: "s1" })
      .childEmit(Menu, MenuEvents.Picked({ value: "s3" }))
      .loaded("conversation", { messages: [], items: [] })
      .expect(title).toHaveText("judge");
  });

  it("begin with the newest of the step when none is named", () => {
    open(ran("failed", copied)).expect(title).toHaveText("draft Copy 1").expect(attr("data-provider-logo", "codex")).toExist();
  });

  it("include a copy that was just sent a message, which is shown then", () => {
    open(ran("failed", copied), { sessionId: "s1" })
      .childEmit(ConversationComposer, ComposerEvents.Sent({ sessionId: "s2" }))
      .loaded("conversation", { messages: [], items: [] })
      .expect(title).toHaveText("draft Copy 1");
  });
});

describe("a conversation that nobody can go on with", () => {
  const closed = (data: WorkflowHierarchyData) => open({ ...data, sessions: [session("s1")] });

  // @spec INV-DUR-050
  it("says why where the composer would be", () => {
    closed(workflowRunData([], { run: { status: "failed", history_pruned_at: null } })).expect(text("Queue its input again as a new run.")).toBeAbsent();
    closed(workflowRunData([], { run: { status: "failed", history_pruned_at: at(0) } }))
      .expect(text("The history of this run was deleted, so it cannot be resumed. Queue its input again as a new run.")).toExist();
    closed(olderRunData()).expect(text("This run is of an older kind that no agent can go on with. Queue its input again as a new run.")).toExist();
    closed(workflowRunData([], { run: { status: "passed", factory_id: PROPOSAL_FACTORY_ID } })).expect(text("A proposal is made only once, so this conversation ends here. Ask for a new one instead.")).toExist();
  });

  it("says where to write to a supervisor instead, and leads there", () => {
    const launch = (manifest: string) =>
      closed(workflowRunData([], { run: { factory_id: SUPERVISOR_FACTORY_ID, manifest_json: manifest } })).expect(text('To tell it something, send a message with "Look now" on the page of its factory.')).toExist();
    const link = role("link", { name: "Open its factory" });
    launch('{"workflow":{"name":"supervisor","version":1},"payload":{"factoryId":"articles"}}').expect(link).toHaveAttribute("href", "/factories/articles").click(link).expectHas(navigatePush(factoryPage("articles")));
    launch("{}").expect(link).toBeAbsent();
  });

  it("still says how much of its context was used", () => {
    closed(olderRunData()).expect(meter).toHaveAttribute("aria-valuetext", "92k of 200k tokens");
  });

  it("does not take what the one that it is a copy of has used for its own", () => {
    const used = (session_id: string, used_tokens: number) => did("token_usage", 9, 9, { session_id, used_tokens, max_tokens: 200_000 });
    const copy = (...items: ReadonlyArray<AgentStreamItemRow>) =>
      open(olderRunData({}, { sessions: [session("s1"), session("s2", { parent_session_id: "s1", forked_from_turn: 1, created_at: at(20) })] }), { sessionId: "s2" }).loaded("conversation", { messages: [], items });
    copy(used("s1", 92_000)).expect(meter).toBeAbsent();
    copy(used("s1", 92_000), used("s2", 10_000)).expect(meter).toHaveAttribute("aria-valuetext", "10k of 200k tokens");
  });
});

describe("a review that the run waits for", () => {
  const approval: ApprovalRow = {
    id: "appr_1", run_id: "run_1", factory_id: "articles", gate_id: "approve", mode: "block", status: "pending", decision: null, reviewer: null, note: "Is the opening clear?",
    rewind_to_stage: null, created_at: at(0), resolved_at: null, annotation_id: null,
  };
  const waiting = () => open(ran("waiting-human-review", [session("s1")], { pendingApprovals: [approval] }));
  const verdict = (words: "good" | "bad" | "rewind") => SubmitReviewCommand.make({ runId: "run_1", factoryId: "articles", approvalId: "appr_1", verdict: words }).pipe(anyAnswer);

  it("can be answered beside the conversation", () => {
    waiting().expect(role("group", { name: "Review of approve" })).toHaveText(/The run waits for your review: approve.*Is the opening clear\?/);
    waiting().click(button("Reject")).expectHas(verdict("bad"));
    waiting().click(button("Send back")).expectHas(verdict("rewind"));
    waiting()
      .click(button("Approve"))
      .expectHas(verdict("good"))
      .expect(button("Approve")).toBeDisabled()
      .resolve(SubmitReviewCommand, { ok: true })
      .sent(ToastProvider, toast.success({ id: "conversation-review", title: "Approved" }))
      .expect(button("Approve")).toBeDisabled(false);
  });

  it("can still be answered when the page could not be read again", () => {
    waiting().loadFailed("run", busy).loadFailed("providers", busy).expect(text("Claude Code, Opus 4.5, high reasoning")).toExist().click(button("Approve")).expectHas(verdict("good"));
  });

  it("says why an answer was not taken", () => {
    waiting()
      .click(button("Approve"))
      .fail(SubmitReviewCommand, new WorkbenchApiError({ status: 409, message: "Somebody answered it already", path: "/v1" }))
      .sent(ToastProvider, toast.error({ id: "conversation-review", title: "The review was not taken", description: "Somebody answered it already" }));
  });
});

describe("closing", () => {
  const asksToClose = (reason: DialogDismissReason) => DialogEvents.RequestedClose({ reason });

  it("is told once the drawer has left the screen", () => {
    open(ran("passed", [session("s1")]))
      .childEmit(Dialog, asksToClose("escape-key"))
      .expect(drawer).toBeAbsent()
      .childEmit(Dialog, DialogEvents.Settled({ open: false }))
      .emitted(AgentConversationEvents.Closed());
  });

  // Reading the page again opened it once more.
  it("takes it out of the address that opened it", () => {
    HtmlScene.start(WorkflowDetailPage, { runId: "run_1", tab: "timeline", stage: "draft", session: "s1" }).loaded("hierarchy", ran("passed", [session("s1")]))
      .childEmit(AgentConversation, AgentConversationEvents.Closed())
      .expectHas(navigateReplace(WorkbenchRoute.WorkflowDetail({ params: { runId: "run_1" }, search: { tab: "timeline" } })));
  });

  it("asks once more over a message that is not sent, but not a press on its own button", () => {
    const warning = role("alert");
    const written = () => open(ran("passed", [session("s1")])).childEmit(ConversationComposer, ComposerEvents.DraftChanged({ isBlank: false }));
    written().childEmit(Dialog, asksToClose("outside-press")).expect(drawer).toExist().expect(warning).toHaveText("Your message is not sent yet. Close again to throw it away.")
      .childEmit(Dialog, asksToClose("outside-press")).expect(drawer).toBeAbsent();
    written().childEmit(Dialog, asksToClose("close-press")).expect(drawer).toBeAbsent();
    written().childEmit(ConversationComposer, ComposerEvents.DraftChanged({ isBlank: true })).childEmit(Dialog, asksToClose("escape-key")).expect(drawer).toBeAbsent();
  });
});

it("tells the thread that a message was sent, which it takes the person to", () => {
  const scene = open(ran("passed", [session("s1")]));
  const thread = (hasSent: boolean) => expect(Scene.children(scene.view, AgentThread).map(({ props }) => ({ props }))).toMatchObject([{ props: { hasSent } }]);
  thread(false);
  scene.childEmit(ConversationComposer, ComposerEvents.Sent({ sessionId: "s1" }));
  thread(true);
});

it("looks again while the run goes on, for a run may move on while nobody is told", () => {
  open(ran("running", [session("s1", { status: "active" })])).subscription("workbench/ConversationLooksAgain", { _tag: "Ticked" }).expectHas(refresh("run-detail"));
  expect(() => open(ran("passed", [session("s1")])).subscription("workbench/ConversationLooksAgain", { _tag: "Ticked" })).toThrow();
});

it("stands beside nothing while the run itself is being loaded", () => {
  HtmlScene.start(AgentConversation, { runId: "run_1", stageId: "draft", sessionId: null }).expect(drawer).toBeAbsent().expect(text("draft").pipe(inside(drawer))).toBeAbsent();
});
