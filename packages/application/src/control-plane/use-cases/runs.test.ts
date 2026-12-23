import { readdirSync, readFileSync } from "node:fs";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "@domains/factory-runs";
import { approvalGates } from "@domains/factory-runs/schema";
import { createApprovalGatesFactory } from "@domains/factory-runs/testing";
import { failureOf, run, tempDir } from "@factorify/testing/testing";
import { decodeUseCaseInput } from "../use-case";
import { listRunMessages, listRunStreamItems, recordRunMessage, recordRunStreamItem } from "./run-transcripts";
import {
  getRun,
  getRunHierarchy,
  listRunAttachments,
  resumeRun,
  runMustExist,
  spawnChildRun,
  uploadRunAttachment,
} from "./runs";
import { sendRunSignal } from "./workflow-signals";
import { claimForW1, openQueuedRunTestDeps } from "../run-workflow/testing";
import { execute } from "./testing";

const setup = () => run(openQueuedRunTestDeps("run_root"));

describe("run use cases", () => {
  it("answers 404 for a missing run before it validates the body", async () => {
    const { db, deps } = await setup();
    const invalidBody = { signalName: 1 };
    expect(sendRunSignal.precondition).toBe(runMustExist);
    const missing = await failureOf(runMustExist(deps, { runId: "run_missing", ...invalidBody }));
    expect(missing.code).toBe("not_found");
    await run(runMustExist(deps, { runId: "run_root", ...invalidBody }));
    const invalid = await failureOf(decodeUseCaseInput(sendRunSignal.id, sendRunSignal.input, { runId: "run_root", ...invalidBody }));
    expect(invalid.code).toBe("bad_request");
    db.raw.close();
  });

  it("shows a child run and its activity in the run's hierarchy, grouped by stage", async () => {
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

    const hierarchy = await run(getRunHierarchy.run(deps, { runId: "run_root", eventLimit: 500 }));
    expect(hierarchy.childrenTree.map((node) => node.id)).toEqual(["run_child"]);
    // The child's own review is on the child's page.
    expect(hierarchy.pendingApprovals.map(({ id }) => id)).toEqual(["gate_of_run_root"]);
    // Spawning the child recorded a child_workflow activity on the same stage.
    expect(hierarchy.activitiesByStage["generate"]?.map((a) => a.activity_kind)).toEqual(["child_workflow"]);

    const detail = await run(getRun.run(deps, { runId: "run_child" }));
    expect(detail.run.id).toBe("run_child");
    db.raw.close();
  });

  it("says when the run has more events than it lists", async () => {
    const { db, deps } = await setup();
    const listed = (eventLimit: number) =>
      run(getRunHierarchy.run(deps, { runId: "run_root", eventLimit })).then(({ events, moreEvents }) => ({ listed: events.length, moreEvents }));
    expect(await listed(10)).toMatchObject({ moreEvents: false });
    for (let index = 0; index < 201; index += 1) await run(deps.instrumentation.emit({ eventType: "metric_recorded", actor: "w1", runId: "run_root", payload: { index } }));
    expect(await listed(10)).toEqual({ listed: 10, moreEvents: true });
    expect(await listed(1000)).toEqual({ listed: 200, moreEvents: true });
    db.raw.close();
  });

  it("narrows the transcript to one session, from any surface", async () => {
    const { db, deps, events } = await setup();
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
    const hierarchy = await run(getRunHierarchy.run(deps, { runId: "run_root", sessionId: "s2", eventLimit: 500 }));
    expect(hierarchy.agentThread.map((m) => m.content_text)).toEqual(["s2"]);
    db.raw.close();
  });

  it("appends a streamed text delta to the item it continues", async () => {
    const { db, deps } = await setup();
    const item = { runId: "run_root", itemId: "itm_1", sessionId: "s1", stageId: "generate", itemType: "message_delta" } as const;
    await run(recordRunStreamItem.run(deps, { ...item, detailText: "Analysing " }));
    const appended = await run(
      recordRunStreamItem.run(deps, { ...item, detailText: "pacing.", appendDelta: true, status: "completed" }),
    );
    expect(appended.item.detail_text).toBe("Analysing pacing.");
    const listed = await run(listRunStreamItems.run(deps, { runId: "run_root", stageId: "generate" }));
    expect(listed.items.map((i) => i.id)).toEqual(["itm_1"]);
    db.raw.close();
  });

  it("keeps a signal sent before the workflow waits for it, and audits the send", async () => {
    const { db, deps } = await setup();
    const sent = await run(
      sendRunSignal.run(deps, { runId: "run_root", signalName: "override_params", payloadJson: "{}" }),
    );
    expect(sent.matchedWaiter).toBe(false);
    expect(sent.signal.status).toBe("delivered");
    const audit = await run(deps.auditLog.page({ limit: 10 }));
    expect(audit.map((entry) => entry.action)).toContain("workflow.signal.sent");
    db.raw.close();
  });

  it("checks the run exists before storing an upload, then records and lists the attachment", async () => {
    const { db, deps: all } = await setup();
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
    db.raw.close();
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
      journal: rowsOf("workflow_journal"),
      signals: rowsOf("workflow_signals"),
      pendingApprovals: rowsOf("approval_gates"),
    });
    const answers = [output];
    for (const [id, input] of [["signals.list", { runId: "run_root" }], ["approvals.list", {}], ["signals.send", { runId: "run_root", signalName: "more" }]] as const) {
      answers.push((await run(execute(deps, id, input))).output);
    }
    expect(JSON.stringify(answers)).not.toContain("deferred_token");
    db.raw.close();
  });

  it("answers not_found when resuming a run that does not exist", async () => {
    const { db, deps } = await setup();
    expect((await failureOf(resumeRun.run(deps, { runId: "run_missing", fromStage: "generate" }))).code).toBe("not_found");
    db.raw.close();
  });
});
