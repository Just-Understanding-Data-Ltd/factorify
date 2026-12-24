import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { toast, ToastProvider } from "../../../components/ui/sonner";
import { WorkbenchApiError } from "../../../lib/errors";
import { anyAnswer, button } from "../../../testing";
import { at } from "../../../testing/conversation";
import { ResumeRunCommand, UploadAttachmentsCommand } from "../queries";
import { ComposerEvents, ConversationComposer } from "./conversation-composer";

const { attr, text } = Locator;
const { label, role } = HtmlLocator;

const field = label("Message to the agent");
const files = label("Attach images or videos");
const agent = label("Who answers");
const send = button("Send");
const busy = new WorkbenchApiError({ status: 503, message: "The control plane is busy", path: "/v1" });

type Props = Parameters<typeof HtmlScene.start<typeof ConversationComposer>>[1];
const given = (over: Partial<Props> = {}): Props => ({ runId: "run_1", stageId: "draft", sessionId: "s1", protocol: "claude-agent-rpc", isRunning: false, copy: null, contextUse: null, ...over });
const start = (over: Partial<Props> = {}) => HtmlScene.start(ConversationComposer, given(over));
/** The composer with a message in it, which the drawer was told of. */
const written = (words: string, over: Partial<Props> = {}) => start(over).type(field, words).emitted(ComposerEvents.DraftChanged({ isBlank: false }));

type Turn = Parameters<typeof ResumeRunCommand.make>[0];
const turn = (over: Partial<Turn> = {}) =>
  ResumeRunCommand.make({ runId: "run_1", fromStage: "draft", invalidateDownstream: true, mode: "resume", prompt: "Shorter", sessionId: "s1", ...over });
const sent = { ok: true, runId: "run_1", fromStage: "draft", status: "queued", mode: "resume", sessionId: "s1", parentSessionId: null, nativeSessionId: null, messageId: "m1", attachmentCount: 0 } as const;

const picture = new File(["shore"], "shore.png", { type: "image/png" });
const stored = { artifactId: "art_1", mimeType: "image/png", filename: "shore.png", mediaUrl: "/media/shore.png", bytes: 2048, sha256: "" };

describe("writing to an agent", () => {
  it("sends what was written with Enter or the button, and makes a new line with Shift and Enter", () => {
    written("Shorter").click(send).expectHas(turn().pipe(anyAnswer));
    written("Shorter").keydown(field, "Enter").expectDefaultPrevented().expectHas(turn().pipe(anyAnswer));
    expect(written("Shorter").keydown(field, "Enter", { shift: true }).expectDefaultPrevented(false).pending).toEqual([]);
    // Enter also ends a word in Japanese or Chinese, which sends nothing.
    expect(written("Shorter").keydown(field, "Enter", { composing: true }).pending).toEqual([]);
  });

  it("sends nothing that is empty", () => {
    start().expect(send).toBeDisabled().expect(send).toHaveAttribute("title", "Write a message first");
    expect(start().type(field, " ").keydown(field, "Enter").expectIgnored().pending).toEqual([]);
  });

  // Return is the only way to a new line on the keyboard of a phone.
  it("leaves Enter to the text when the field was reached with a finger", () => {
    const touched = start().fire(field, "pointerdown", { pointerType: "touch" });
    expect(touched.type(field, "Shorter").emitted(ComposerEvents.DraftChanged({ isBlank: false })).keydown(field, "Enter").expectDefaultPrevented(false).pending).toEqual([]);
  });

  it("does not send again while it is being sent, and keeps what was typed until it is", () => {
    const sending = written("Shorter").click(send).keepPending(ResumeRunCommand);
    sending.expect(button("Sending")).toBeDisabled().expect(field).toHaveValue("Shorter");
    expect(sending.keydown(field, "Enter").expectIgnored().pending).toHaveLength(1);

    sending.fail(ResumeRunCommand, busy).expect(role("alert")).toHaveText("The control plane is busy").expect(field).toHaveValue("Shorter").expect(send).toBeDisabled(false);
  });

  it("empties itself once the message is sent, and says that the run goes on", () => {
    written("Shorter")
      .click(send)
      .resolve(ResumeRunCommand, sent)
      .sent(ToastProvider, toast.success({ id: "turn-s1", title: "Sent to the agent. The run carries on from there." }))
      .emitted(ComposerEvents.DraftChanged({ isBlank: true }))
      .emitted(ComposerEvents.Sent({ sessionId: "s1" }))
      .expect(field).toHaveValue("").expect(send).toBeDisabled();
  });

  it("keeps what is written for the next message while this one is being sent", () => {
    const after = (words: string, left: string) =>
      written("Shorter")
        .click(send).keepPending(ResumeRunCommand)
        .type(field, words)
        .resolve(ResumeRunCommand, sent)
        .sent(ToastProvider, toast.success({ id: "turn-s1", title: "Sent to the agent. The run carries on from there." }))
        .emitted(ComposerEvents.DraftChanged({ isBlank: false }))
        .emitted(ComposerEvents.Sent({ sessionId: "s1" }))
        .expect(field).toHaveValue(left);
    after("Shorter\nAnd warmer", "And warmer");
    after("Longer", "Longer");
  });

  it("begins a conversation with a step that has none, which cannot be copied", () => {
    written("Shorter", { sessionId: null }).expect(button("In a copy")).toBeAbsent().click(send).expectHas(ResumeRunCommand.make({ runId: "run_1", fromStage: "draft", invalidateDownstream: true, mode: "resume", prompt: "Shorter" }).pipe(anyAnswer));
  });

  it("can be written while the run is at work, and says when it can be sent", () => {
    const working = written("Shorter", { isRunning: true });
    working.expect(text("The run is at work. A message can be sent once")).toExist().expect(send).toBeDisabled();
    expect(working.keydown(field, "Enter").expectIgnored().pending).toEqual([]);
    working.props(given()).expect(send).toBeDisabled(false).expect(field).toHaveValue("Shorter");
  });
});

describe("pictures and videos for an agent", () => {
  it("are uploaded as they are picked or dropped, and go with the message", () => {
    const upload = UploadAttachmentsCommand.make({ runId: "run_1", files: [picture] }).pipe(anyAnswer);
    const attached = start().change(files, { files: [picture] }).expectHas(upload).expect(button("Wait until the files are uploaded")).toBeDisabled().resolve(UploadAttachmentsCommand, [stored]).emitted(ComposerEvents.DraftChanged({ isBlank: false }));
    attached.expect(role("img", { name: "shore.png" })).toHaveAttribute("src", "/media/shore.png");
    attached.click(send).expectHas(ResumeRunCommand.make({ runId: "run_1", fromStage: "draft", invalidateDownstream: true, mode: "resume", sessionId: "s1", attachmentIds: ["art_1"] }).pipe(anyAnswer));

    start().fire(attr("data-composer"), "dragenter").expect(text("Drop images or videos to attach them")).toExist()
      .drop(attr("data-composer"), { files: [picture] }).expect(text("Drop images or videos to attach them")).toBeAbsent().expectHas(upload);
  });

  it("can be taken off again", () => {
    start().change(files, { files: [picture] }).resolve(UploadAttachmentsCommand, [stored]).emitted(ComposerEvents.DraftChanged({ isBlank: false }))
      .click(button("Remove shore.png")).emitted(ComposerEvents.DraftChanged({ isBlank: true })).expect(role("img", { name: "shore.png" })).toBeAbsent();
  });

  it("say why they could not be uploaded, and leave the message as it was", () => {
    written("Like this").change(files, { files: [picture] }).fail(UploadAttachmentsCommand, busy).expect(role("alert")).toHaveText("The control plane is busy").expect(field).toHaveValue("Like this").expect(send).toBeDisabled(false);
  });
});

describe("a message into a copy", () => {
  const whole = { sessionId: "s1", after: null };

  it("is asked for with a button, says so, and is taken back the same way", () => {
    start().expect(button("In a copy")).toHaveAttribute("aria-pressed", "false").click(button("In a copy")).emitted(ComposerEvents.CopyChanged({ copy: whole }));
    start({ copy: whole })
      .expect(button("In a copy")).toHaveAttribute("aria-pressed", "true").expect(text("This goes into a copy of the conversation.")).toExist()
      .click(button("Do not make a copy")).emitted(ComposerEvents.CopyChanged({ copy: null }));
  });

  it("goes there, and says that it did", () => {
    written("Shorter", { copy: whole })
      .click(send)
      .expectHas(turn({ mode: "fork" }).pipe(anyAnswer))
      .resolve(ResumeRunCommand, { ...sent, mode: "fork", sessionId: "s2", parentSessionId: "s1" })
      .sent(ToastProvider, toast.success({ id: "turn-s2", title: "Sent into a copy. The run carries on from there." }))
      .emitted(ComposerEvents.DraftChanged({ isBlank: true }))
      .emitted(ComposerEvents.Sent({ sessionId: "s2" }));
  });

  it("may begin after an earlier answer, by the conversation that gave it", () => {
    const after = { sessionId: "s0", after: { turnIndex: 3, at: at(9) } };
    written("Shorter", { copy: after }).expect(text("This goes into a copy with everything up to the answer of")).toExist().click(send).expectHas(turn({ mode: "fork", sessionId: "s0", forkFromTurn: 3 }).pipe(anyAnswer));
  });

  // The control plane goes on with a conversation by the agent that holds it, whatever else it is asked.
  it("is what another agent needs, for a conversation stays with its own", () => {
    const other = () => start().change(agent, "codex-app-server").emitted(ComposerEvents.CopyChanged({ copy: whole })).props(given({ copy: whole })).expect(attr("data-provider-logo", "codex")).toExist();
    other().type(field, "Shorter").emitted(ComposerEvents.DraftChanged({ isBlank: false })).click(send).expectHas(turn({ mode: "fork", protocol: "codex-app-server" }).pipe(anyAnswer));

    // Without the copy it is the conversation's own agent again.
    other().click(button("Do not make a copy")).emitted(ComposerEvents.CopyChanged({ copy: null })).props(given()).expect(agent).toHaveValue("claude-agent-rpc");
    start({ copy: whole }).change(agent, "claude-agent-rpc").expect(agent).toHaveValue("claude-agent-rpc");
  });

  it("is not made of another conversation that is gone on to, whose own agent answers there", () => {
    start().change(agent, "codex-app-server").emitted(ComposerEvents.CopyChanged({ copy: whole })).props(given({ copy: whole })).props(given({ sessionId: "s2" }))
      .expect(agent).toHaveValue("claude-agent-rpc")
      .type(field, "Shorter").emitted(ComposerEvents.DraftChanged({ isBlank: false })).click(send).expectHas(turn({ sessionId: "s2" }).pipe(anyAnswer));
  });
});

it("says how much of its context the agent has used, or that nobody knows", () => {
  const meter = role("meter", { name: "Context used" });
  start({ contextUse: { percent: 46, text: "92k of 200k tokens" } }).expect(meter).toHaveAttributes({ "aria-valuenow": "46", "aria-valuetext": "92k of 200k tokens" }).expect(text("46%")).toExist();
  start().expect(meter).toBeAbsent().expect(text("Context not known")).toExist();
});
