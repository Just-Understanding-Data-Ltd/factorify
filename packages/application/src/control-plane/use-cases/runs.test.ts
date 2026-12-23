import { readdirSync, readFileSync } from "node:fs";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "@domains/factory-runs";
import { failureOf, run, tempDir } from "@factorify/testing/testing";
import { type ControlPlaneDeps, decodeUseCaseInput, positiveWholeNumber } from "../use-case";
import { listRunMessages, listRunStreamItems, recordRunMessage, recordRunStreamItem } from "./run-transcripts";
import {
  getRun,
  getRunHierarchy,
  listRunAttachments,
  recordRunActivity,
  resumeRun,
  runMustExist,
  spawnChildRun,
  uploadRunAttachment,
} from "./runs";
import { awaitRunSignal, sendRunSignal } from "./workflow-signals";
import { claimForW1, openQueuedRunTestDeps } from "../run-workflow/testing";

const setup = () => run(openQueuedRunTestDeps("run_root"));

const activity = {
  stageId: "generate",
  activityName: "generate-script",
  activityKind: "agent",
  status: "completed",
  workerId: "w1",
  attempt: 1,
} as const;

/** Worker w1 claims run_root, so it holds the lease of attempt 1. */
const claimRoot = async (deps: ControlPlaneDeps) => {
  expect(await run(claimForW1(deps))).toMatchObject({ id: "run_root", attempts: 1 });
};

describe("run use cases", () => {
  it("answers 404 for a missing run before it validates the body, as the activity route always has", async () => {
    const { db, deps } = await setup();
    const invalidBody = { ...activity, activityKind: "api-media" };
    expect(recordRunActivity.precondition).toBe(runMustExist);
    const missing = await failureOf(runMustExist(deps, { runId: "run_missing", ...invalidBody }));
    expect(missing.code).toBe("not_found");
    await run(runMustExist(deps, { runId: "run_root", ...invalidBody }));
    const invalid = await failureOf(decodeUseCaseInput(recordRunActivity.id, recordRunActivity.input, { runId: "run_root", ...invalidBody }));
    expect(invalid.code).toBe("bad_request");
    db.raw.close();
  });

  it("records an activity, announces it and shows it in the run's hierarchy grouped by stage", async () => {
    const { db, deps, events } = await setup();
    await claimRoot(deps);
    const recorded = await run(recordRunActivity.run(deps, { runId: "run_root", ...activity }));
    expect(recorded.activity.status).toBe("completed");
    expect(events.filter((e) => e.type === "run.activity").map((e) => e.payload["activityId"])).toEqual([
      recorded.activity.id,
    ]);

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

    const hierarchy = await run(getRunHierarchy.run(deps, { runId: "run_root", eventLimit: "abc" }));
    expect(hierarchy.childrenTree.map((node) => node.id)).toEqual(["run_child"]);
    // Spawning the child recorded a child_workflow activity on the same stage.
    expect(hierarchy.activitiesByStage["generate"]?.map((a) => a.activity_kind).sort()).toEqual(["agent", "child_workflow"]);
    expect(hierarchy.events.map((e) => e.event_type)).toContain("activity_completed");

    const detail = await run(getRun.run(deps, { runId: "run_child" }));
    expect(detail.run.id).toBe("run_child");
    db.raw.close();
  });

  it("reads a whole-number query value leniently, as ?limit= always has been", () => {
    expect(positiveWholeNumber(undefined, 500)).toBe(500);
    expect(positiveWholeNumber("abc", 500)).toBe(500);
    expect(positiveWholeNumber("-5", 500)).toBe(500);
    expect(positiveWholeNumber("2.9", 500)).toBe(2);
    expect(positiveWholeNumber(40, 500)).toBe(40);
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
    const hierarchy = await run(getRunHierarchy.run(deps, { runId: "run_root", sessionId: "s2" }));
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

  it("buffers a signal sent before anyone awaits it, then hands it to the awaiting worker", async () => {
    const { db, deps } = await setup();
    const sent = await run(
      sendRunSignal.run(deps, { runId: "run_root", signalName: "override_params", payloadJson: "{}" }),
    );
    expect(sent.matchedWaiter).toBe(false);
    // Only the worker holding the run may await it (INV-DUR-014).
    await run(claimForW1(deps));
    const awaited = await run(
      awaitRunSignal.run(deps, { runId: "run_root", signalName: "override_params", workerId: "w1", attempt: 1 }),
    );
    expect(awaited.status).toBe("resolved");
    const audit = await run(deps.enterpriseRepo.listAuditKeyset({}));
    expect(audit.items.map((entry) => entry.action)).toContain("workflow.signal.sent");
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

  it("answers not_found when resuming a run that does not exist", async () => {
    const { db, deps } = await setup();
    expect((await failureOf(resumeRun.run(deps, { runId: "run_missing", fromStage: "generate" }))).code).toBe("not_found");
    db.raw.close();
  });
});
