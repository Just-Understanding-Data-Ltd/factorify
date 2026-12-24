import { readdirSync, readFileSync } from "node:fs";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "@domains/factory-runs";
import { approvalGates } from "@domains/factory-runs/schema";
import { createApprovalGatesFactory } from "@domains/factory-runs/testing";
import { failureOf, run, tempDir } from "@factorify/testing/testing";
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

const setup = () => run(openQueuedRunTestDeps("run_root"));

describe("run use cases", () => {
  it("answers 404 for a missing run when the body is valid, and 400 when it is not", async () => {
    const { deps } = await setup();
    const send = (body: object) => failureOf(execute(deps, sendRunSignal.id, { runId: "run_missing", ...body }));
    expect((await send({ signalName: "go" })).code).toBe("not_found");
    expect((await send({ signalName: 1 })).code).toBe("bad_request");
  });

  it("shows a child run and its activity in the run's hierarchy", async () => {
    const { db, deps } = await setup();
    const child = await run(
      spawnChildRun.run(deps, {
        parentRunId: "run_root",
        parentStageId: "generate",
        factoryId: "example-editorial",
        runId: "run_child",
        title: "Child",
        payloadJson: "{}",
      }),
    );
    expect(child.depth).toBe(1);
    for (const run_id of ["run_root", "run_child"]) {
      db.orm.insert(approvalGates).values(createApprovalGatesFactory({ id: `gate_of_${run_id}`, run_id, status: "pending" })).run();
    }

    const hierarchy = await run(getRunHierarchy.run(deps, { runId: "run_root", eventLimit: 500, withoutTranscript: false }));
    expect(hierarchy.childrenTree.map((node) => node.id)).toEqual(["run_child"]);
    // The child's own review is on the child's page.
    expect(hierarchy.pendingApprovals.map(({ id }) => id)).toEqual(["gate_of_run_root"]);
    // Spawning the child recorded a child_workflow activity on the same stage.
    expect(hierarchy.activities.map(({ stage_id, activity_kind }) => [stage_id, activity_kind])).toEqual([["generate", "child_workflow"]]);

    const detail = await run(getRun.run(deps, { runId: "run_child" }));
    expect(detail.run.id).toBe("run_child");
  });

  it("says what the factory of a run and the arm it was made with are called, when it was made with one", async () => {
    const { db, deps } = await setup();
    const named = (runId: string) => run(getRunHierarchy.run(deps, { runId, eventLimit: 10, withoutTranscript: true })).then(({ factoryName, armSlug }) => ({ factoryName, armSlug }));
    db.raw.exec(`UPDATE factories SET name = 'Weekly letter'`);
    expect(await named("run_root")).toEqual({ factoryName: "Weekly letter", armSlug: undefined });
    const { arm } = await run(createBanditArm.run(deps, { factoryId: "example-editorial", slug: "warm-tone", configJson: "{}" }));
    db.raw.prepare(`UPDATE factory_runs SET arm_id = ?`).run(arm.id);
    expect(await named("run_root")).toEqual({ factoryName: "Weekly letter", armSlug: "warm-tone" });
  });

  // Its page said $0.00, as if it had been free.
  it("says which providers a key paid that did not say what their work costs", async () => {
    const { deps } = await setup();
    const unpriced = () => run(getRunHierarchy.run(deps, { runId: "run_root", eventLimit: 10, withoutTranscript: true })).then(({ unpricedProviders }) => unpricedProviders);
    await run(claimForW1(deps));
    const step = { runId: "run_root", attempt: 1, name: "draft", kind: "step" } as const;
    const answer = { authMode: "api_key", ok: true, durationMs: 1 } as const;
    await run(deps.runWorkflow.startStep("w1", step));
    expect(await unpriced()).toBeUndefined();
    const usage = [{ ...answer, providerId: "claude", listPriceMillicents: 900 }, { ...answer, providerId: "codex" }, { ...answer, providerId: "pi", authMode: "oauth" }] as const;
    await run(deps.runWorkflow.finishStep("w1", { ...step, outcome: { ok: true, value: "A draft" }, durationMs: 1, usage }));
    expect(await unpriced()).toEqual(["codex"]);
  });

  it("says when the run has more events than it lists", async () => {
    const { deps } = await setup();
    const listed = (eventLimit: number) =>
      run(getRunHierarchy.run(deps, { runId: "run_root", eventLimit, withoutTranscript: true })).then(({ events, moreEvents }) => ({ listed: events.length, moreEvents }));
    const before = await listed(10);
    expect(before.moreEvents).toBe(false);
    for (let index = 0; index < 201; index += 1) await run(deps.instrumentation.emit({ eventType: "metric_recorded", actor: "w1", runId: "run_root", payload: { index } }));
    expect(await listed(10)).toEqual({ listed: 10, moreEvents: true });
    expect(await listed(300)).toEqual({ listed: before.listed + 201, moreEvents: false });
  });

  // The page looked for it among the events it was sent, so one long answer of an agent was enough to lose it.
  // @spec INV-WF-082
  it("says where a changed workflow first left something out, however much has happened since", async () => {
    const { deps } = await setup();
    const divergedOn = (runId: string) => run(getRunHierarchy.run(deps, { runId, eventLimit: 10, withoutTranscript: true })).then(({ diverged, events }) => ({ diverged, listed: events.some(({ event_type }) => event_type === "replay_diverged") }));
    await run(claimForW1(deps));
    const step = { runId: "run_root", attempt: 1, kind: "step" } as const;
    for (const name of ["draft", "charge"]) {
      await run(deps.runWorkflow.startStep("w1", { ...step, name }));
      await run(deps.runWorkflow.finishStep("w1", { ...step, name, outcome: { ok: true, value: name }, durationMs: 1 }));
    }
    expect(await divergedOn("run_root")).toEqual({ diverged: undefined, listed: false });
    await run(deps.runWorkflow.startStep("w1", { ...step, name: "charge-card", insteadOf: "charge" }));
    for (let index = 0; index < 11; index += 1) await run(deps.instrumentation.emit({ eventType: "metric_recorded", actor: "w1", runId: "run_root", payload: { index } }));
    expect(await divergedOn("run_root")).toMatchObject({ diverged: { name: "charge-card", insteadOf: "charge" }, listed: false });
  });

  it("narrows the transcript to one session, from any surface", async () => {
    const { deps, events } = await setup();
    for (const sessionId of ["s1", "s2"]) {
      await run(
        recordRunMessage.run(deps, { runId: "run_root", sessionId, stageId: "generate", role: "assistant", contentText: sessionId }),
      );
    }
    const s1 = await run(listRunMessages.run(deps, { runId: "run_root", sessionId: "s1" }));
    expect(s1.messages.map((m) => m.content_text)).toEqual(["s1"]);
    // An empty query value filters nothing.
    const all = await run(listRunMessages.run(deps, { runId: "run_root", sessionId: "" }));
    expect(all.messages).toHaveLength(2);
    expect(events.filter((e) => e.type === "run.message")).toHaveLength(2);
    const hierarchy = await run(getRunHierarchy.run(deps, { runId: "run_root", sessionId: "s2", eventLimit: 500, withoutTranscript: false }));
    expect(hierarchy.agentThread.map((m) => m.content_text)).toEqual(["s2"]);
  });

  it("leaves the transcript out for a reader who asks for each conversation by itself", async () => {
    const { deps } = await setup();
    await run(recordRunMessage.run(deps, { runId: "run_root", sessionId: "s1", stageId: "generate", role: "assistant", contentText: "Done" }));
    await run(recordRunStreamItem.run(deps, { runId: "run_root", itemId: "itm_1", sessionId: "s1", stageId: "generate", itemType: "message_delta", detailText: "Done" }));
    const said = async (query: object) => {
      const input = await run(Schema.decodeUnknownEffect(getRunHierarchy.input)({ runId: "run_root", ...query }));
      const { agentThread, streamItems } = await run(getRunHierarchy.run(deps, input));
      return [agentThread.length, streamItems.length];
    };
    expect(await said({})).toEqual([1, 1]);
    expect(await said({ withoutTranscript: "true" })).toEqual([0, 0]);
  });

  it("appends a streamed text delta to the item it continues", async () => {
    const { deps } = await setup();
    const item = { runId: "run_root", itemId: "itm_1", sessionId: "s1", stageId: "generate", itemType: "message_delta" } as const;
    await run(recordRunStreamItem.run(deps, { ...item, detailText: "Analysing " }));
    const appended = await run(
      recordRunStreamItem.run(deps, { ...item, detailText: "pacing.", appendDelta: true, status: "completed" }),
    );
    expect(appended.item.detail_text).toBe("Analysing pacing.");
    const listed = await run(listRunStreamItems.run(deps, { runId: "run_root", stageId: "generate" }));
    expect(listed.items.map((i) => i.id)).toEqual(["itm_1"]);
  });

  it("keeps a signal sent before the workflow waits for it, and audits the send", async () => {
    const { deps } = await setup();
    const sent = await run(
      sendRunSignal.run(deps, { runId: "run_root", signalName: "override_params", payloadJson: "{}" }),
    );
    expect(sent.matchedWaiter).toBe(false);
    expect(sent.signal.status).toBe("delivered");
    const audit = await run(deps.auditLog.page({ limit: 10 }));
    expect(audit.map((entry) => entry.action)).toContain("workflow.signal.sent");
  });

  it("checks the run exists before storing an upload, then records and lists the attachment", async () => {
    const { deps: all } = await setup();
    const deps = { ...all, artifactsRoot: tempDir() };
    let reads = 0;
    const read = Effect.sync(() => {
      reads += 1;
      return { originalFilename: "ref.png", mimeType: "image/png", body: Buffer.from("png") };
    });
    expect((await failureOf(uploadRunAttachment(deps, "run_missing", read))).code).toBe("not_found");
    expect(reads).toBe(0);
    expect(readdirSync(deps.artifactsRoot)).toEqual([]);

    const { attachment } = await run(uploadRunAttachment(deps, "run_root", read));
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
    const listed = await run(listRunAttachments.run(deps, { runId: "run_root" }));
    expect(listed.attachments.map((a) => a.mediaUrl)).toEqual([attachment.mediaUrl]);
  });

  it("sends every column that is on record of a run, whatever an old row holds, but never the token that answers a wait", async () => {
    const { db, deps } = await setup();
    await run(claimForW1(deps));
    await run(execute(deps, "workers.askWait", { workerId: "w1", runId: "run_root", attempt: 1, wait: { kind: "review", name: "final" } }));
    await run(execute(deps, "signals.send", { runId: "run_root", signalName: "note" }));
    db.raw.exec(`UPDATE factory_runs SET status = 'compacting', priority = 'whenever'`);
    const rowsOf = (table: string) => db.raw.prepare(`SELECT * FROM ${table}`).all().map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => column !== "deferred_token")));

    const { output } = await run(execute(deps, "runs.hierarchy", { runId: "run_root" }));
    expect(output).toMatchObject({
      run: rowsOf("factory_runs")[0],
      signals: rowsOf("workflow_signals"),
      pendingApprovals: rowsOf("approval_gates"),
    });
    const answers = [output];
    for (const [id, input] of [["signals.list", { runId: "run_root" }], ["approvals.list", {}], ["signals.send", { runId: "run_root", signalName: "more" }]] as const) {
      answers.push((await run(execute(deps, id, input))).output);
    }
    expect(JSON.stringify(answers)).not.toContain("deferred_token");
  });

  it("answers not_found when resuming a run that does not exist", async () => {
    const { deps } = await setup();
    expect((await failureOf(resumeRun.run(deps, { runId: "run_missing", fromStage: "generate" }))).code).toBe("not_found");
  });
});
