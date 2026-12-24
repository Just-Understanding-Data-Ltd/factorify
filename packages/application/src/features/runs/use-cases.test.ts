import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { sha256Hex } from "@domains/factory-runs";
import { approvalGates } from "@domains/factory-runs/schema";
import { createApprovalGatesFactory } from "@domains/factory-runs/testing";
import { tempDir } from "@factorify/testing/testing";
import { listRunMessages, listRunStreamItems, recordRunMessage, recordRunStreamItem } from "../run-transcripts/use-cases";
import {
  getRun,
  getRunHierarchy,
  listRunAttachments,
  resumeRun,
  spawnChildRun,
  uploadRunAttachment,
} from "./use-cases";
import { createBanditArm } from "../bandits/use-cases";
import { sendRunSignal } from "../workflow-signals/use-cases";
import { claimForW1, openQueuedRunTestDeps } from "../../workflows/run-workflow/testing";
import { execute } from "../../platform/testing";

const setup = () => openQueuedRunTestDeps("run_root");

describe("run use cases", () => {
  it.effect("answers 404 for a missing run when the body is valid, and 400 when it is not", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    const send = (body: object) => Effect.flip(execute(deps, sendRunSignal.id, { runId: "run_missing", ...body }));
    expect((yield* send({ signalName: "go" })).code).toBe("not_found");
    expect((yield* send({ signalName: 1 })).code).toBe("bad_request");
  }));

  it.effect("shows a child run and its activity in the run's hierarchy", () => Effect.gen(function* () {
    const { db, deps } = yield* setup();
    const child = yield* spawnChildRun.run(deps, {
      parentRunId: "run_root",
      parentStageId: "generate",
      factoryId: "example-editorial",
      runId: "run_child",
      title: "Child",
      payloadJson: "{}",
    });
    expect(child.depth).toBe(1);
    for (const run_id of ["run_root", "run_child"]) {
      db.orm.insert(approvalGates).values(createApprovalGatesFactory({ id: `gate_of_${run_id}`, run_id, status: "pending" })).run();
    }

    const hierarchy = yield* getRunHierarchy.run(deps, { runId: "run_root", eventLimit: 500, withoutTranscript: false });
    expect(hierarchy.childrenTree.map((node) => node.id)).toEqual(["run_child"]);
    // The child's own review is on the child's page.
    expect(hierarchy.pendingApprovals.map(({ id }) => id)).toEqual(["gate_of_run_root"]);
    // Spawning the child recorded a child_workflow activity on the same stage.
    expect(hierarchy.activities.map(({ stage_id, activity_kind }) => [stage_id, activity_kind])).toEqual([["generate", "child_workflow"]]);

    const detail = yield* getRun.run(deps, { runId: "run_child" });
    expect(detail.run.id).toBe("run_child");
  }));

  it.effect("says what the factory of a run and the arm it was made with are called, when it was made with one", () => Effect.gen(function* () {
    const { db, deps } = yield* setup();
    const named = (runId: string) => Effect.map(getRunHierarchy.run(deps, { runId, eventLimit: 10, withoutTranscript: true }), ({ factoryName, armSlug }) => ({ factoryName, armSlug }));
    db.raw.exec(`UPDATE factories SET name = 'Weekly letter'`);
    expect(yield* named("run_root")).toEqual({ factoryName: "Weekly letter", armSlug: undefined });
    const { arm } = yield* createBanditArm.run(deps, { factoryId: "example-editorial", slug: "warm-tone", configJson: "{}" });
    db.raw.prepare(`UPDATE factory_runs SET arm_id = ?`).run(arm.id);
    expect(yield* named("run_root")).toEqual({ factoryName: "Weekly letter", armSlug: "warm-tone" });
  }));

  // Its page said $0.00, as if it had been free.
  it.effect("says which providers a key paid that did not say what their work costs", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    const unpriced = () => Effect.map(getRunHierarchy.run(deps, { runId: "run_root", eventLimit: 10, withoutTranscript: true }), ({ unpricedProviders }) => unpricedProviders);
    yield* claimForW1(deps);
    const step = { runId: "run_root", attempt: 1, name: "draft", kind: "step" } as const;
    const answer = { authMode: "api_key", ok: true, durationMs: 1 } as const;
    yield* deps.runWorkflow.startStep("w1", step);
    expect(yield* unpriced()).toBeUndefined();
    const usage = [{ ...answer, providerId: "claude", listPriceMillicents: 900 }, { ...answer, providerId: "codex" }, { ...answer, providerId: "pi", authMode: "oauth" }] as const;
    yield* deps.runWorkflow.finishStep("w1", { ...step, outcome: { ok: true, value: "A draft" }, durationMs: 1, usage });
    expect(yield* unpriced()).toEqual(["codex"]);
  }));

  it.effect("says when the run has more events than it lists", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    const listed = (eventLimit: number) =>
      Effect.map(getRunHierarchy.run(deps, { runId: "run_root", eventLimit, withoutTranscript: true }), ({ events, moreEvents }) => ({ listed: events.length, moreEvents }));
    const before = yield* listed(10);
    expect(before.moreEvents).toBe(false);
    for (let index = 0; index < 201; index += 1) yield* deps.instrumentation.emit({ eventType: "metric_recorded", actor: "w1", runId: "run_root", payload: { index } });
    expect(yield* listed(10)).toEqual({ listed: 10, moreEvents: true });
    expect(yield* listed(300)).toEqual({ listed: before.listed + 201, moreEvents: false });
  }));

  // The page looked for it among the events it was sent, so one long answer of an agent was enough to lose it.
  // @spec INV-WF-082
  it.effect("says where a changed workflow first left something out, however much has happened since", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    const divergedOn = (runId: string) => Effect.map(getRunHierarchy.run(deps, { runId, eventLimit: 10, withoutTranscript: true }), ({ diverged, events }) => ({ diverged, listed: events.some(({ event_type }) => event_type === "replay_diverged") }));
    yield* claimForW1(deps);
    const step = { runId: "run_root", attempt: 1, kind: "step" } as const;
    for (const name of ["draft", "charge"]) {
      yield* deps.runWorkflow.startStep("w1", { ...step, name });
      yield* deps.runWorkflow.finishStep("w1", { ...step, name, outcome: { ok: true, value: name }, durationMs: 1 });
    }
    expect(yield* divergedOn("run_root")).toEqual({ diverged: undefined, listed: false });
    yield* deps.runWorkflow.startStep("w1", { ...step, name: "charge-card", insteadOf: "charge" });
    for (let index = 0; index < 11; index += 1) yield* deps.instrumentation.emit({ eventType: "metric_recorded", actor: "w1", runId: "run_root", payload: { index } });
    expect(yield* divergedOn("run_root")).toMatchObject({ diverged: { name: "charge-card", insteadOf: "charge" }, listed: false });
  }));

  it.effect("narrows the transcript to one session, from any surface", () => Effect.gen(function* () {
    const { deps, events } = yield* setup();
    for (const sessionId of ["s1", "s2"]) {
      yield* recordRunMessage.run(deps, { runId: "run_root", sessionId, stageId: "generate", role: "assistant", contentText: sessionId });
    }
    const s1 = yield* listRunMessages.run(deps, { runId: "run_root", sessionId: "s1" });
    expect(s1.messages.map((m) => m.content_text)).toEqual(["s1"]);
    // An empty query value filters nothing.
    const all = yield* listRunMessages.run(deps, { runId: "run_root", sessionId: "" });
    expect(all.messages).toHaveLength(2);
    expect(events.filter((e) => e.type === "run.message")).toHaveLength(2);
    const hierarchy = yield* getRunHierarchy.run(deps, { runId: "run_root", sessionId: "s2", eventLimit: 500, withoutTranscript: false });
    expect(hierarchy.agentThread.map((m) => m.content_text)).toEqual(["s2"]);
  }));

  it.effect("leaves the transcript out for a reader who asks for each conversation by itself", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    yield* recordRunMessage.run(deps, { runId: "run_root", sessionId: "s1", stageId: "generate", role: "assistant", contentText: "Done" });
    yield* recordRunStreamItem.run(deps, { runId: "run_root", itemId: "itm_1", sessionId: "s1", stageId: "generate", itemType: "message_delta", detailText: "Done" });
    const said = (query: object) => Effect.gen(function* () {
      const input = yield* Schema.decodeUnknownEffect(getRunHierarchy.input)({ runId: "run_root", ...query });
      const { agentThread, streamItems } = yield* getRunHierarchy.run(deps, input);
      return [agentThread.length, streamItems.length];
    });
    expect(yield* said({})).toEqual([1, 1]);
    expect(yield* said({ withoutTranscript: "true" })).toEqual([0, 0]);
  }));

  it.effect("appends a streamed text delta to the item it continues", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    const item = { runId: "run_root", itemId: "itm_1", sessionId: "s1", stageId: "generate", itemType: "message_delta" } as const;
    yield* recordRunStreamItem.run(deps, { ...item, detailText: "Analysing " });
    const appended = yield* recordRunStreamItem.run(deps, { ...item, detailText: "pacing.", appendDelta: true, status: "completed" });
    expect(appended.item.detail_text).toBe("Analysing pacing.");
    const listed = yield* listRunStreamItems.run(deps, { runId: "run_root", stageId: "generate" });
    expect(listed.items.map((i) => i.id)).toEqual(["itm_1"]);
  }));

  it.effect("keeps a signal sent before the workflow waits for it, and audits the send", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    const sent = yield* sendRunSignal.run(deps, { runId: "run_root", signalName: "override_params", payloadJson: "{}" });
    expect(sent.matchedWaiter).toBe(false);
    expect(sent.signal.status).toBe("delivered");
    const audit = yield* deps.auditLog.page({ limit: 10 });
    expect(audit.map((entry) => entry.action)).toContain("workflow.signal.sent");
  }));

  it.effect("checks the run exists before storing an upload, then records and lists the attachment", () => Effect.gen(function* () {
    const { deps: all } = yield* setup();
    const deps = { ...all, artifactsRoot: tempDir() };
    let reads = 0;
    const read = Effect.sync(() => {
      reads += 1;
      return { originalFilename: "ref.png", mimeType: "image/png", body: Buffer.from("png") };
    });
    expect((yield* Effect.flip(uploadRunAttachment(deps, "run_missing", read))).code).toBe("not_found");
    expect(reads).toBe(0);
    expect(readdirSync(deps.artifactsRoot)).toEqual([]);

    const { attachment } = yield* uploadRunAttachment(deps, "run_root", read);
    const { artifactId, filename } = attachment;
    expect(artifactId).toMatch(/^art_[0-9a-f]{12}$/);
    expect(filename).toMatch(/^att_[0-9a-f]{12}-ref\.png$/);
    expect(attachment).toEqual({
      artifactId,
      runId: "run_root",
      filename,
      originalFilename: "ref.png",
      mimeType: "image/png",
      bytes: 3,
      sha256: sha256Hex("png"),
      backend: "local-fs",
      storageKey: `run_root/attachments/${filename}`,
      uri: `file://${deps.artifactsRoot}/run_root/attachments/${filename}`,
      mediaUrl: `/v1/artifacts/run_root/${filename}`,
    });
    expect(readFileSync(attachment.uri.slice("file://".length), "utf8")).toBe("png");
    const listed = yield* listRunAttachments.run(deps, { runId: "run_root" });
    expect(listed.attachments.map((a) => a.mediaUrl)).toEqual([attachment.mediaUrl]);
  }));

  it.effect("sends every column that is on record of a run, whatever an old row holds, but never the token that answers a wait", () => Effect.gen(function* () {
    const { db, deps } = yield* setup();
    yield* claimForW1(deps);
    yield* execute(deps, "workers.askWait", { workerId: "w1", runId: "run_root", attempt: 1, wait: { kind: "review", name: "final" } });
    yield* execute(deps, "signals.send", { runId: "run_root", signalName: "note" });
    db.raw.exec(`UPDATE factory_runs SET status = 'compacting', priority = 'whenever'`);
    const rowsOf = (table: string) => db.raw.prepare(`SELECT * FROM ${table}`).all().map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => column !== "deferred_token")));

    const { output } = yield* execute(deps, "runs.hierarchy", { runId: "run_root" });
    expect(output).toMatchObject({
      run: rowsOf("factory_runs")[0],
      signals: rowsOf("workflow_signals"),
      pendingApprovals: rowsOf("approval_gates"),
    });
    const answers = [output];
    for (const [id, input] of [["signals.list", { runId: "run_root" }], ["approvals.list", {}], ["signals.send", { runId: "run_root", signalName: "more" }]] as const) {
      answers.push((yield* execute(deps, id, input)).output);
    }
    expect(JSON.stringify(answers)).not.toContain("deferred_token");
  }));

  it.effect("answers not_found when resuming a run that does not exist", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    expect((yield* Effect.flip(resumeRun.run(deps, { runId: "run_missing", fromStage: "generate" }))).code).toBe("not_found");
  }));
});
