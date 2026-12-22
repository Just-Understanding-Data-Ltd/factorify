import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { ControlPlaneError } from "../schemas";
import { decodeUseCaseInput, positiveWholeNumber } from "../use-case";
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
import { claimRun, registerWorker } from "./workers";
import { openFactoryTestDeps } from "../run-workflow/testing";

// The use cases run straight against an in-memory database: no HTTP server, no ports.
const setup = async () => {
  const { db, deps, events } = await Effect.runPromise(openFactoryTestDeps());
  await Effect.runPromise(deps.execRepo.ensureQueue("default", "intake", 4));
  await Effect.runPromise(
    deps.queueAndon.pushBatch("default", {
      factoryId: "example-editorial",
      items: [{ runId: "run_root", title: "Root", payloadJson: "{}" }],
    }),
  );
  return { db, deps, events };
};

const failureOf = async <A>(effect: Effect.Effect<A, ControlPlaneError>): Promise<ControlPlaneError> => {
  const error = await Effect.runPromise(Effect.flip(effect));
  expect(error).toBeInstanceOf(ControlPlaneError);
  return error;
};

const activity = {
  stageId: "generate",
  activityName: "generate-script",
  activityKind: "agent",
  status: "completed",
  workerId: "w1",
  attempt: 1,
} as const;

/** Worker w1 claims run_root, so it holds the lease of attempt 1. */
const claimRoot = async (deps: Awaited<ReturnType<typeof setup>>["deps"]) => {
  await Effect.runPromise(deps.workerRegistry.register({ workerId: "w1", hostSlug: "studio", name: "Studio", capabilities: [], workflows: ["article@1"] }));
  const claimed = await Effect.runPromise(
    deps.execRepo.claimNextRun("w1", { leaseTtlSec: 90, dailySpendCapMillicents: null, now: new Date() }),
  );
  expect(claimed?.job).toMatchObject({ id: "run_root", attempts: 1 });
};

describe("run use cases", () => {
  it("answers 404 for a missing run before it validates the body, as the activity route always has", async () => {
    const { db, deps } = await setup();
    const invalidBody = { ...activity, activityKind: "api-media" };
    expect(recordRunActivity.precondition).toBe(runMustExist);
    const missing = await failureOf(runMustExist(deps, { runId: "run_missing", ...invalidBody }));
    expect(missing.code).toBe("not_found");
    await Effect.runPromise(runMustExist(deps, { runId: "run_root", ...invalidBody }));
    const invalid = await failureOf(decodeUseCaseInput(recordRunActivity.id, recordRunActivity.input, { runId: "run_root", ...invalidBody }));
    expect(invalid.code).toBe("bad_request");
    db.raw.close();
  });

  it("records an activity, announces it and shows it in the run's hierarchy grouped by stage", async () => {
    const { db, deps, events } = await setup();
    await claimRoot(deps);
    const recorded = await Effect.runPromise(recordRunActivity.run(deps, { runId: "run_root", ...activity }));
    expect(recorded.activity.status).toBe("completed");
    expect(events.filter((e) => e.type === "run.activity").map((e) => e.payload["activityId"])).toEqual([
      recorded.activity.id,
    ]);

    const child = await Effect.runPromise(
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

    const hierarchy = await Effect.runPromise(getRunHierarchy.run(deps, { runId: "run_root", eventLimit: "abc" }));
    expect(hierarchy.childrenTree.map((node) => node.id)).toEqual(["run_child"]);
    // Spawning the child recorded a child_workflow activity on the same stage.
    expect(hierarchy.activitiesByStage["generate"]?.map((a) => a.activity_kind).sort()).toEqual(["agent", "child_workflow"]);
    expect(hierarchy.events.map((e) => e.event_type)).toContain("activity_completed");

    const detail = await Effect.runPromise(getRun.run(deps, { runId: "run_child" }));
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
      await Effect.runPromise(
        recordRunMessage.run(deps, { runId: "run_root", sessionId, stageId: "generate", role: "assistant", contentText: sessionId }),
      );
    }
    const s1 = await Effect.runPromise(listRunMessages.run(deps, { runId: "run_root", sessionId: "s1" }));
    expect(s1.messages.map((m) => m.content_text)).toEqual(["s1"]);
    // An empty query value filters nothing.
    const all = await Effect.runPromise(listRunMessages.run(deps, { runId: "run_root", sessionId: "" }));
    expect(all.messages).toHaveLength(2);
    expect(events.filter((e) => e.type === "run.message")).toHaveLength(2);
    const hierarchy = await Effect.runPromise(getRunHierarchy.run(deps, { runId: "run_root", sessionId: "s2" }));
    expect(hierarchy.agentThread.map((m) => m.content_text)).toEqual(["s2"]);
    db.raw.close();
  });

  it("appends a streamed text delta to the item it continues", async () => {
    const { db, deps } = await setup();
    const item = { runId: "run_root", itemId: "itm_1", sessionId: "s1", stageId: "generate", itemType: "message_delta" } as const;
    await Effect.runPromise(recordRunStreamItem.run(deps, { ...item, detailText: "Analysing " }));
    const appended = await Effect.runPromise(
      recordRunStreamItem.run(deps, { ...item, detailText: "pacing.", appendDelta: true, status: "completed" }),
    );
    expect(appended.item.detail_text).toBe("Analysing pacing.");
    const listed = await Effect.runPromise(listRunStreamItems.run(deps, { runId: "run_root", stageId: "generate" }));
    expect(listed.items.map((i) => i.id)).toEqual(["itm_1"]);
    db.raw.close();
  });

  it("buffers a signal sent before anyone awaits it, then hands it to the awaiting worker", async () => {
    const { db, deps } = await setup();
    const sent = await Effect.runPromise(
      sendRunSignal.run(deps, { runId: "run_root", signalName: "override_params", payloadJson: "{}" }),
    );
    expect(sent.matchedWaiter).toBe(false);
    // Only the worker holding the run may await it (INV-DUR-014).
    await Effect.runPromise(registerWorker.run(deps, { workerId: "w1", hostSlug: "studio", name: "Studio", capabilities: [], workflows: ["article@1"] }));
    await Effect.runPromise(claimRun.run(deps, { workerId: "w1" }));
    const awaited = await Effect.runPromise(
      awaitRunSignal.run(deps, { runId: "run_root", signalName: "override_params", workerId: "w1", attempt: 1 }),
    );
    expect(awaited.status).toBe("resolved");
    const audit = await Effect.runPromise(deps.enterpriseRepo.listAuditKeyset({}));
    expect(audit.items.map((entry) => entry.action)).toContain("workflow.signal.sent");
    db.raw.close();
  });

  it("checks the run exists before storing an upload, then records and lists the attachment", async () => {
    const { db, deps } = await setup();
    let stored = 0;
    const store = Effect.sync(() => {
      stored += 1;
      return {
        artifactId: "art_1",
        filename: "att_1-ref.png",
        mimeType: "image/png",
        backend: "local-fs",
        storageKey: "run_root/attachments/att_1-ref.png",
        uri: "file:///tmp/att_1-ref.png",
        sha256: "0",
        bytes: 1,
      };
    });
    expect((await failureOf(uploadRunAttachment(deps, "run_missing", store))).code).toBe("not_found");
    expect(stored).toBe(0);

    const uploaded = await Effect.runPromise(uploadRunAttachment(deps, "run_root", store));
    expect(uploaded.attachment.artifactId).toBe("art_1");
    const listed = await Effect.runPromise(listRunAttachments.run(deps, { runId: "run_root" }));
    expect(listed.attachments.map((a) => a.mediaUrl)).toEqual(["/v1/artifacts/run_root/att_1-ref.png"]);
    db.raw.close();
  });

  it("answers not_found when resuming a run that does not exist", async () => {
    const { db, deps } = await setup();
    expect((await failureOf(resumeRun.run(deps, { runId: "run_missing", fromStage: "generate" }))).code).toBe("not_found");
    db.raw.close();
  });
});
