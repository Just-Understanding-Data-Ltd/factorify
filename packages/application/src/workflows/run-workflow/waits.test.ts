import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { defaultFactorifyConfig, mergeFactorifyConfig } from "@factorify/config";
import type { Wait } from "@factorify/sdk/protocol";
import { sweepControlPlane } from "../maintenance";
import { failed, later, NEVER_SLOWS, ok, reopen, t, useWorkflowTest } from "./testing";
import { resolveApproval } from "../../features/approvals/use-cases";
import { cancelRun, terminateRun } from "../../features/runs/run-control";
import { resumeRun } from "../../features/runs/use-cases";
import { sendRunSignal } from "../../features/workflow-signals/use-cases";

useWorkflowTest();

const review = (name: string, more: { readonly rewindTo?: string; readonly show?: string } = {}) => ({ kind: "review", name, ...more }) as const;
const timer = (name: string, durationMs: number) => ({ kind: "timer", name, durationMs }) as const;
const signal = (name: string) => ({ kind: "signal", name }) as const;
const child = (name: string, factoryId = "fac") => ({ kind: "child", name, factoryId, title: "Part", input: { n: 1 } }) as const;

describe("reviews", () => {
  // @spec INV-WF-014, INV-WF-015
  it("holds the run at a pending review, and an approval is the review's value and queues the run", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    expect(yield* run.ask(review("ok", { show: "draft one" }))).toEqual({ state: "waiting" });
    // Nothing is asked of a person until the run is put down.
    expect((yield* t.deps.workflow.listPendingApprovals())).toEqual([]);
    expect(yield* run.waitFor("ok")).toBe("waiting-human-review");
    expect(t.eventsOf("r1", "approval_requested")).toMatchObject([{ stageId: "ok" }]);
    expect((yield* t.entries("r1")).at(-1)).toMatchObject({ name: "ok", status: "waiting", show: "draft one" });
    yield* t.decide("r1", "ok", "approved", { note: "good" });
    expect(t.runRow("r1").status).toBe("queued");
    const again = yield* t.take("r1");
    expect(yield* again.ask(review("ok"))).toEqual({ state: "ready", outcome: ok({ by: "alice", note: "good", automatic: false }) });
    expect(yield* again.finish()).toBe("passed");
  })));

  // @spec INV-DUR-016
  it("is refused to an attempt whose run has moved on, and nothing is asked of a person", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* terminateRun.run(t.deps, { runId: "r1", actor: "alice", reason: "stop" });
    expect(yield* t.code(run.ask(review("ok")))).toBe("conflict");
    expect(yield* t.code(run.waitFor("ok"))).toBe("conflict");
    expect(yield* t.deps.workflow.listPendingApprovals()).toEqual([]);
    expect(t.runRow("r1").status).toBe("terminated");
  })));

  it("is decided by a human_approval signal too", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(review("ok"));
    yield* run.waitFor("ok");
    yield* sendRunSignal.run(t.deps, {
        runId: "r1",
        signalName: "human_approval:ok",
        sender: "bob",
        payloadJson: JSON.stringify({ decision: "approved", reviewer: "bob" }),
      });
    expect(yield* (yield* t.take("r1")).ask(review("ok"))).toMatchObject({ state: "ready", outcome: { ok: true, value: { by: "bob" } } });
  })));

  // @spec INV-DUR-029
  it("refuses a decision nobody asks for yet, so that no reviewer thinks it was taken", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    const decide = (signalName: string) =>
      sendRunSignal.run(t.deps, { runId: "r1", signalName, sender: "bob", payloadJson: '{"decision":"approved"}' });
    expect(yield* t.code(decide("human_approval:ok"))).toBe("conflict");
    expect(yield* t.code(decide("human_approval"))).toBe("conflict");
    expect(yield* t.deps.workflow.listSignalsForRun("r1")).toEqual([]);
    yield* run.ask(review("ok"));
    yield* run.waitFor("ok");
    expect(yield* t.code(decide("human_approval:other"))).toBe("conflict");
    expect(yield* decide("human_approval:ok")).toMatchObject({ nextRunStatus: "queued" });
  })));

  // @spec INV-DUR-029
  it("refuses a decision that cannot be read, and the review waits on", () => Effect.runPromise(Effect.gen(function* () {
    const unreadable = ['{"decision":"lgtm"}', '{"decision":"approved","tags":"good"}', '{"decision":"approved","note":null}', "{}"];
    const decide = (signalName: string, payloadJson: string, wakeRun: boolean) =>
      sendRunSignal.run(t.deps, { runId: "r1", signalName, sender: "bob", payloadJson, wakeRun });
    const refuseAll = Effect.fnUntraced(function* () {
      for (const payload of unreadable) {
        for (const name of ["human_approval", "human_approval:ok"]) {
          for (const wake of [true, false]) expect(yield* t.code(decide(name, payload, wake)), `${name} ${payload}`).toBe("bad_request");
        }
      }
    });
    const run = yield* t.begin("r1");
    yield* refuseAll();
    expect(yield* t.deps.workflow.listSignalsForRun("r1")).toEqual([]);
    yield* run.ask(review("ok"));
    yield* run.waitFor("ok");
    yield* refuseAll();
    expect(yield* t.deps.workflow.listSignalsForRun("r1")).toMatchObject([{ signal_name: "human_approval:ok", status: "waiting" }]);
    expect(yield* t.deps.workflow.listPendingApprovals()).toHaveLength(1);
    expect(t.runRow("r1").status).toBe("waiting-human-review");
    expect(yield* decide("human_approval", '{"decision":"approved"}', false)).toMatchObject({ nextRunStatus: "queued" });
  })));

  // @spec INV-WF-015
  it("lets the factory's rule approve good work at once, and holds work nothing judged", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1", "auto");
    expect(yield* run.ask(review("early"))).toEqual({ state: "waiting" });
    yield* run.judge("judge", 95);
    expect(yield* run.ask(review("late"))).toMatchObject({ state: "ready", outcome: { ok: true, value: { automatic: true } } });
    expect(yield* run.waitFor("early")).toBe("waiting-human-review");
  })));

  // @spec INV-WF-027
  it("lets a person overrule a judge that turned the work down", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.judge("judge", 20, 1);
    yield* run.ask(review("ok"));
    yield* run.waitFor("ok");
    yield* t.decide("r1", "ok", "approved");
    const again = yield* t.take("r1");
    expect(yield* again.finish()).toBe("passed");
  })));

  // @spec INV-WF-015
  it("ends the run on a rejection", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(review("ok"));
    yield* run.waitFor("ok");
    yield* t.decide("r1", "ok", "rejected", { note: "off topic" });
    expect(t.runRow("r1").status).toBe("rejected");
    expect((yield* t.entries("r1")).at(-1)?.outcome).toEqual(failed("rejected", "off topic"));
    expect(yield* t.claim()).toBeNull();
  })));

  // @spec INV-WF-015
  it("asks for the review again when a rejected run is resumed, and keeps the work", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(review("ok"));
    yield* run.waitFor("ok");
    yield* t.decide("r1", "ok", "rejected", { note: "off topic" });
    yield* t.resume("r1");
    expect(t.runRow("r1").status).toBe("queued");
    expect(yield* t.journal("r1")).toEqual(["write:completed", "ok:forgotten"]);
    const again = yield* t.take("r1");
    expect(yield* again.ask(review("ok"))).toEqual({ state: "waiting" });
    expect(yield* again.waitFor("ok")).toBe("waiting-human-review");
    expect(yield* t.deps.workflow.listPendingApprovals()).toMatchObject([{ run_id: "r1", gate_id: "ok" }]);
  })));

  // @spec INV-WF-019
  it("never goes back to what a step only noted while it is under way", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.step("write");
    yield* run.startStep("clip");
    yield* run.step("clip##job-1");
    yield* run.ask(review("ok"));
    yield* run.waitFor("ok");
    expect(yield* t.code(t.decide("r1", "ok", "rewind", { rewindToStage: "clip##job-1" }))).toBe("bad_request");
    yield* t.decide("r1", "ok", "rewind", { note: "again" });
    expect((yield* (yield* t.take("r1")).open()).feedback).toMatchObject({ step: "write", note: "again" });
  })));

  // @spec INV-WF-022
  it("goes back to the named step, else the workflow's rewindTo, else the step before the review", () => Effect.runPromise(Effect.gen(function* () {
    for (const [runId, wait, named, target] of [
      ["named", review("ok", { rewindTo: "polish" }), "write", "write"],
      ["said", review("ok", { rewindTo: "write" }), undefined, "write"],
      ["before", review("ok"), undefined, "polish"],
    ] as const) {
      const run = yield* t.begin(runId);
      yield* run.step("polish", "polished");
      yield* run.judge("judge", 85);
      yield* run.ask(wait);
      yield* run.waitFor("ok");
      yield* t.decide(runId, "ok", "rewind", { note: "again", ...(named ? { rewindToStage: named } : {}) });
      expect(t.runRow(runId), runId).toMatchObject({ status: "queued", current_stage: target });
      const again = yield* t.take(runId);
      const opened = yield* again.open();
      expect(opened.feedback, runId).toEqual({ step: target, note: "again", previous: target === "write" ? "draft one" : "polished" });
      expect(opened.finished.map((f) => f.name), runId).toEqual(target === "write" ? [] : ["write"]);
      yield* again.finish(failed("stop"));
      later(1000);
    }
  })));

  // @spec INV-WF-019
  it("refuses to go back when nothing came before the review, or to a name the run never used", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.ask(review("ok"));
    yield* run.waitFor("ok");
    const approvalId = yield* t.gate("r1", "ok");
    expect(yield* t.code(resolveApproval.run(t.deps, { approvalId, decision: "rewind", reviewer: "alice" }))).toBe("bad_request");
    expect(yield* t.code(resolveApproval.run(t.deps, { approvalId, decision: "rewind", reviewer: "alice", rewindToStage: "nope" }))).toBe("bad_request");
    expect(t.runRow("r1").status).toBe("waiting-human-review");
  })));

  // @spec INV-WF-019, INV-DUR-018
  it("goes back only to what has finished and still stands, and changes nothing when it refuses", () => Effect.runPromise(Effect.gen(function* () {
    const first = yield* t.begin("r1");
    yield* first.step("polish");
    yield* first.ask(review("ok"));
    yield* first.waitFor("ok");
    yield* t.decide("r1", "ok", "rewind", { rewindToStage: "write" });
    const run = yield* t.take("r1");
    yield* run.step("write", "draft two");
    yield* run.ask(review("ok"));
    yield* run.ask(signal("answer"));
    yield* run.ask(timer("cool", 60_000));
    yield* run.waitFor("ok", "answer", "cool");
    const state = Effect.gen(function* () {
      return {
        run: t.runRow("r1"),
        journal: yield* t.entries("r1"),
        gates: yield* t.deps.workflow.listPendingApprovals(),
        signals: yield* t.deps.workflow.listSignalsForRun("r1"),
      };
    });
    const before = yield* state;
    for (const name of ["ok", "answer", "cool", "polish"]) {
      expect(yield* t.code(t.decide("r1", "ok", "rewind", { rewindToStage: name })), name).toBe("bad_request");
    }
    expect(yield* state).toEqual(before);
    yield* t.decide("r1", "ok", "rewind", { rewindToStage: "write" });
    expect(t.runRow("r1")).toMatchObject({ status: "queued", current_stage: "write" });
  })));

  // @spec INV-DUR-005
  it("lets an operator resume at any name the run ever had, but not at a step's note", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.startStep("clip");
    yield* run.step("clip##job-1");
    yield* run.ask(review("ok"));
    yield* run.waitFor("ok");
    const before = yield* t.entries("r1");
    expect(yield* t.code(t.resume("r1", "clip##job-1"))).toBe("bad_request");
    expect(yield* t.entries("r1")).toEqual(before);
    expect(t.runRow("r1").status).toBe("waiting-human-review");
    // A review that waits is forgotten by itself, and naming it once more finds nothing left to forget.
    for (let time = 0; time < 2; time += 1) {
      yield* t.resume("r1", "ok");
      expect(t.runRow("r1")).toMatchObject({ status: "queued", current_stage: "ok" });
      expect((yield* t.journal("r1")).filter((entry) => !entry.startsWith("clip"))).toEqual(["write:completed", "ok:forgotten"]);
    }
  })));
});

describe("timers", () => {
  // @spec INV-WF-014, INV-WF-016
  it("sleeps until the timer is due, across claims and however often it is asked", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    expect(yield* run.ask(timer("cool", 60_000))).toEqual({ state: "waiting" });
    later(30_000);
    expect(yield* run.ask(timer("cool", 60_000))).toEqual({ state: "waiting" });
    expect(yield* run.waitFor("cool")).toBe("sleeping");
    later(29_000);
    yield* sweepControlPlane(t.deps, new Date());
    expect(t.runRow("r1").status).toBe("sleeping");
    later(1000);
    yield* sweepControlPlane(t.deps, new Date());
    expect(t.runRow("r1").status).toBe("queued");
    expect(yield* (yield* t.take("r1")).ask(timer("cool", 60_000))).toEqual({ state: "ready", outcome: ok(null) });
  })));

  // @spec INV-WF-013
  it("queues the run at once when the timer came due between asking and leaving", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(timer("cool", 1000));
    later(1000);
    expect(yield* run.waitFor("cool")).toBe("queued");
    expect(yield* (yield* t.take("r1")).ask(timer("cool", 1000))).toMatchObject({ state: "ready" });
  })));

  // @spec INV-WF-086
  it.each(["asked for", "waited for"])("finishes timers in the order of their time when no sweep has seen them: the later one is %s first", (seen) => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(timer("long", 2000));
    yield* run.ask(timer("short", 1000));
    later(3000);
    if (seen === "asked for") expect(yield* run.ask(timer("long", 2000))).toMatchObject({ state: "ready" });
    else expect(yield* run.waitFor("long", "short")).toBe("queued");
    const again = seen === "asked for" ? run : yield* t.take("r1");
    expect((yield* again.open()).finished.map(({ name }) => name)).toEqual(["write", "short", "long"]);
  })));

  // @spec INV-WF-086
  it("leaves the due timer of another run to wake that run", () => Effect.runPromise(Effect.gen(function* () {
    const other = yield* t.begin("r2");
    yield* other.ask(timer("nap", 1000));
    yield* other.waitFor("nap");
    const run = yield* t.begin("r1");
    yield* run.ask(timer("nap", 1000));
    later(2000);
    expect(yield* run.ask(timer("nap", 1000))).toMatchObject({ state: "ready" });
    expect(t.runRow("r2").status).toBe("sleeping");
    yield* sweepControlPlane(t.deps, new Date());
    expect(t.runRow("r2").status).toBe("queued");
  })));

  it("finishes at once with no time to wait, and refuses a time that is not one", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    expect(yield* run.ask(timer("now", 0))).toMatchObject({ state: "ready" });
    for (const durationMs of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1e15]) {
      expect(yield* t.code(run.ask(timer("bad", durationMs))), String(durationMs)).toBe("bad_request");
    }
  })));
});

describe("signals", () => {
  // @spec INV-DUR-012
  it("are taken in the order they were stored in, also when the clock goes back", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* t.send("r1", "answer", "first");
    later(-1000);
    yield* t.send("r1", "answer", "second");
    expect(yield* run.ask(signal("answer"))).toEqual({ state: "ready", outcome: ok("first") });
  })));

  // @spec INV-DUR-029
  it("may not have the name a reviewer's decision is sent under", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    expect(yield* t.code(run.ask(signal("human_approval")))).toBe("bad_request");
    expect(yield* t.journal("r1")).toEqual(["write:completed"]);
  })));

  // @spec INV-WF-017
  it("consumes buffered signals in the order they were sent, one for each entry", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* t.send("r1", "answer", "first");
    yield* t.send("r1", "answer", "second");
    expect(yield* run.ask(signal("answer"))).toEqual({ state: "ready", outcome: ok("first") });
    expect(yield* run.ask(signal("answer"))).toEqual({ state: "ready", outcome: ok("first") });
    const left = t.db.raw.prepare(`SELECT payload_json FROM workflow_signals WHERE run_id = 'r1' AND status = 'delivered'`).all();
    expect(left.map((row) => row["payload_json"])).toEqual(['"second"']);
  })));

  // @spec INV-WF-013
  it("wakes a run that sleeps on it", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(signal("answer"));
    expect(yield* run.waitFor("answer")).toBe("sleeping");
    yield* t.send("r1", "other", "x");
    expect(t.runRow("r1").status).toBe("sleeping");
    yield* t.send("r1", "answer", "yes");
    expect(t.runRow("r1").status).toBe("queued");
    expect(yield* (yield* t.take("r1")).ask(signal("answer"))).toEqual({ state: "ready", outcome: ok("yes") });
  })));

  // @spec INV-WF-013
  it("is not missed when it lands between asking and leaving", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    expect(yield* run.ask(signal("answer"))).toEqual({ state: "waiting" });
    yield* t.send("r1", "answer", "just in time");
    expect(t.runRow("r1").status).toBe("running");
    expect(yield* run.waitFor("answer")).toBe("queued");
    expect(yield* (yield* t.take("r1")).ask(signal("answer"))).toEqual({ state: "ready", outcome: ok("just in time") });
  })));
});

describe("the value of a signal", () => {
  const text = { kind: "signal", name: "reply", accepts: { schema: { type: "string" }, definitions: {} } } as const;
  const send = (payloadJson: string) => sendRunSignal.run(t.deps, { runId: "r1", signalName: "reply", payloadJson, sender: "ann" });

  // @spec INV-DUR-052
  it("is refused with the reason when it does not fit, and the run waits on", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(text);
    yield* run.waitFor("reply");
    const refused = yield* Effect.flip(send("42"));
    expect(refused.code).toBe("bad_request");
    expect(refused.message).toContain("Expected string");
    expect(yield* t.deps.workflow.listSignalsForRun("r1")).toMatchObject([{ signal_name: "reply", status: "waiting" }]);
    expect(t.runRow("r1").status).toBe("sleeping");
    expect(yield* send('"yes"')).toMatchObject({ matchedWaiter: true, nextRunStatus: "queued" });
    expect(yield* (yield* t.take("r1")).ask(text)).toEqual({ state: "ready", outcome: ok("yes") });
  })));

  // @spec INV-DUR-052
  it("is set aside with an event when it was sent early and does not fit, and the next one is taken", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* send("42");
    yield* send('"yes"');
    const announced: Array<string> = [];
    t.deps.bus.subscribe(({ type }) => announced.push(type));
    expect(yield* run.ask(text)).toEqual({ state: "ready", outcome: ok("yes") });
    expect(announced).toEqual(["workflow_signal_refused"]);
    expect(t.eventsOf("r1", "workflow_signal_refused")).toMatchObject([{ stageId: "reply", signalName: "reply", reason: "Expected string" }]);
    const signals = yield* t.deps.workflow.listSignalsForRun("r1");
    expect(signals.map(({ payload_json, status }) => [payload_json, status])).toEqual([['"yes"', "consumed"], ["42", "refused"]]);

    const other = yield* t.begin("r2");
    yield* t.send("r2", "reply", 42);
    expect(yield* other.ask(text)).toEqual({ state: "waiting" });
    expect(yield* other.waitFor("reply")).toBe("sleeping");
    yield* t.send("r2", "reply", "yes");
    expect(t.runRow("r2").status).toBe("queued");
  })));

  // @spec INV-DUR-052
  it("is taken whatever it is when the wait does not say what it accepts, or says what cannot be checked", () => Effect.runPromise(Effect.gen(function* () {
    for (const [runId, wait] of [
      ["old", signal("reply")],
      ["odd", { ...signal("reply"), accepts: { schema: { not: { type: "number" } }, definitions: {} } }],
      ["lost", { ...signal("reply"), accepts: { schema: { $ref: "#/$defs/Gone" }, definitions: {} } }],
    ] as const) {
      const run = yield* t.begin(runId);
      yield* run.ask(wait);
      yield* t.send(runId, "reply", 42);
      expect(yield* run.ask(wait), runId).toEqual({ state: "ready", outcome: ok(42) });
      yield* run.finish();
    }
  })));

  const unread = { ok: false, error: { signature: "value_unreadable", message: '"reply" holds a value that does not fit its schema', step: "reply" } } as const;

  // @spec INV-DUR-053
  it("is forgotten by a resume when the run failed because it could not be read", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(signal("reply"));
    yield* t.send("r1", "reply", 42);
    expect(yield* run.finish(unread)).toBe("failed");
    yield* t.resume("r1");
    expect(yield* t.journal("r1")).toEqual(["write:completed", "reply:forgotten"]);
    // One that comes before a worker takes the run is taken too.
    yield* t.send("r1", "reply", "yes");
    expect(yield* (yield* t.take("r1")).ask(signal("reply"))).toEqual({ state: "ready", outcome: ok("yes") });
  })));

  // @spec INV-DUR-053
  it("is kept by a resume of a run that failed for another reason", () => Effect.runPromise(Effect.gen(function* () {
    for (const [runId, outcome] of [
      ["other", failed("no_source")],
      ["nameless", failed("value_unreadable")],
      ["elsewhere", { ok: false, error: { ...unread.error, step: "write" } }],
    ] as const) {
      const run = yield* t.begin(runId);
      yield* run.ask(signal("reply"));
      yield* t.send(runId, "reply", 42);
      yield* run.finish(outcome);
      yield* t.resume(runId);
      expect(yield* t.journal(runId), runId).toEqual(["write:completed", "reply:completed"]);
      yield* (yield* t.take(runId)).finish();
      later(1000);
    }
  })));
});

describe("child runs", () => {
  // @spec INV-DUR-026
  it("ends with its parent as the call that started it says, and else as the settings do", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask({ ...child("left"), parentClosePolicy: "abandon" });
    yield* run.ask({ ...child("stopped"), parentClosePolicy: "terminate" });
    yield* run.ask(child("asked"));
    const children = (yield* t.entries("r1")).filter(({ kind }) => kind === "child");
    yield* terminateRun.run(t.deps, { runId: "r1", actor: "alice", reason: "stop" });
    expect(children.map(({ name, childRunId }) => [name, t.runRow(childRunId ?? "").status])).toEqual([["left", "queued"], ["stopped", "terminated"], ["asked", "cancelled"]]);
  })));

  it("counts against the most children a run may have, as any child does", () => Effect.runPromise(Effect.gen(function* () {
    yield* reopen(mergeFactorifyConfig({ runs: { ...defaultFactorifyConfig.runs, maxChildrenPerRun: 1 } }));
    const run = yield* t.begin("r1");
    expect(yield* run.ask(child("one"))).toEqual({ state: "waiting" });
    expect(yield* run.ask(child("two"))).toMatchObject({ state: "ready", outcome: { ok: false, error: { signature: "child_refused" } } });
  })));

  const childOf = (runId: string, name: string) =>
    t.entries(runId).pipe(Effect.map((all) => all.find((e) => e.name === name)?.childRunId ?? ""));

  // @spec INV-WF-014, INV-WF-018
  it.each([{ body: "text" }, null])("starts one child, and its value wakes the parent: %j", (value) => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(child("part"));
    yield* run.ask(child("part"));
    const childId = yield* childOf("r1", "part");
    expect(t.db.raw.prepare(`SELECT COUNT(*) AS n FROM factory_runs WHERE parent_run_id = 'r1'`).get()?.["n"]).toBe(1);
    expect(yield* run.waitFor("part")).toBe("sleeping");
    const part = yield* t.take(childId);
    later(7000);
    expect((yield* part.open()).input).toEqual({ n: 1 });
    expect(yield* part.finish(ok(value))).toBe("passed");
    expect(t.runRow("r1").status).toBe("queued");
    const again = yield* t.take("r1");
    expect(yield* again.ask(child("part"))).toEqual({ state: "ready", outcome: ok(value) });
    const activities = yield* t.deps.runHierarchy.listActivities("r1", "part");
    expect(activities.find(({ child_run_id }) => child_run_id === childId)?.duration_ms).toBe(7000);
  })));

  // @spec INV-WF-018
  it("is a failure outcome when the child fails, or is cancelled, or may not start", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(child("part"));
    yield* run.ask(child("other"));
    yield* run.waitFor("part", "other");
    const part = yield* t.take(yield* childOf("r1", "part"));
    yield* part.finish(failed("no_source", "nothing found"));
    expect(t.runRow("r1").status).toBe("queued");
    yield* cancelRun.run(t.deps, { runId: yield* childOf("r1", "other"), actor: "alice", reason: "stop" });
    const again = yield* t.take("r1");
    expect(yield* again.ask(child("part"))).toEqual({ state: "ready", outcome: failed("no_source", "nothing found") });
    expect(yield* again.ask(child("other"))).toMatchObject({ state: "ready", outcome: { ok: false } });
    expect(yield* again.ask(child("third", "no-such-factory"))).toMatchObject({
      state: "ready",
      outcome: { ok: false, error: { signature: "child_refused" } },
    });
    expect((yield* t.entries("r1")).find(({ name }) => name === "third")).toMatchObject({ status: "failed", childRunId: null });
    expect(t.db.raw.prepare(`SELECT COUNT(*) AS n FROM factory_runs WHERE parent_run_id = 'r1'`).get()?.["n"]).toBe(2);
  })));

  // @spec INV-WF-018
  it.each(["child_rejected", "child_terminated", "child_timed_out", "child_failed"])("wakes the parent with a failure when the child ends another way: %s", (signature) => Effect.runPromise(Effect.gen(function* () {
    yield* reopen(NEVER_SLOWS);
    const run = yield* t.begin("r1");
    yield* run.ask(child("part"));
    yield* run.waitFor("part");
    const childId = yield* childOf("r1", "part");
    if (signature === "child_terminated") yield* terminateRun.run(t.deps, { runId: childId, actor: "alice", reason: "stop" });
    if (signature === "child_rejected") {
      const part = yield* t.take(childId);
      yield* part.ask(review("ok"));
      yield* part.waitFor("ok");
      yield* t.decide(childId, "ok", "rejected");
    }
    if (signature === "child_timed_out") {
      t.db.raw.prepare(`UPDATE factory_runs SET execution_timeout_sec = 60 WHERE id = ?`).run(childId);
      later(61_000);
      yield* sweepControlPlane(t.deps, new Date());
    }
    // Every worker that takes it dies.
    while (signature === "child_failed" && t.runRow(childId).status !== "failed") {
      yield* t.register("w1");
      yield* t.take(childId);
      later(3_600_000);
      yield* sweepControlPlane(t.deps, new Date());
      later(3_600_000);
    }
    expect(t.runRow("r1").status).toBe("queued");
    yield* t.register("w1");
    expect(yield* (yield* t.take("r1")).ask(child("part"))).toMatchObject({ state: "ready", outcome: { ok: false, error: { signature } } });
  })));

  // @spec INV-WF-013
  it("does not make the parent wait again when the child ended before it left", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(child("part"));
    const part = yield* t.take(yield* childOf("r1", "part"));
    yield* part.finish(ok("quick"));
    expect(t.runRow("r1").status).toBe("running");
    expect(yield* run.waitFor("part")).toBe("queued");
  })));

  // @spec INV-DUR-020
  it("closes the child with its parent, which forgets the wait", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(child("part"));
    yield* run.waitFor("part");
    const childId = yield* childOf("r1", "part");
    yield* terminateRun.run(t.deps, { runId: "r1", actor: "alice", reason: "stop" });
    expect(t.runRow(childId).status).toBe("cancelled");
    expect(t.runRow("r1").status).toBe("terminated");
    expect(yield* t.journal("r1")).toEqual(["write:completed", "part:forgotten"]);
  })));

  // @spec INV-DUR-024
  it("cancels a child nobody waits for any more when the run is sent back past it, and starts another", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(child("part"));
    yield* run.ask(review("ok"));
    yield* run.waitFor("part", "ok");
    const first = yield* childOf("r1", "part");
    yield* t.decide("r1", "ok", "rewind", { rewindToStage: "write", note: "again" });
    expect(t.runRow(first).status).toBe("cancelled");
    const again = yield* t.take("r1");
    yield* again.step("write", "draft two");
    yield* again.ask(child("part"));
    const second = yield* lastChildOf("r1", "part");
    expect(second).not.toBe(first);
  })));

  /** The child that a run waits for at an entry, or waited for last. */
  const lastChildOf = (runId: string, name: string) =>
    t.entries(runId).pipe(Effect.map((all) => all.filter((entry) => entry.name === name).at(-1)?.childRunId ?? ""));

  /** A parent whose child made its film and then failed at the upload, and which failed with it. */
  const failedWithChild = Effect.gen(function* () {
    yield* reopen(NEVER_SLOWS);
    const run = yield* t.begin("r1");
    yield* run.ask(child("part"));
    yield* run.waitFor("part");
    const childId = yield* lastChildOf("r1", "part");
    const part = yield* t.take(childId);
    yield* part.step("film", "clip");
    yield* part.startStep("upload");
    yield* part.finishStep("upload", failed("no_key"));
    yield* part.finish(failed("no_key"));
    const told = yield* t.take("r1");
    expect(yield* told.ask(child("part"))).toEqual({ state: "ready", outcome: failed("no_key") });
    yield* told.finish(failed("no_key"));
    later(1000);
    return childId;
  });

  // @spec INV-DUR-059
  it("goes on where it failed when its parent is resumed, and does no finished step again", () => Effect.runPromise(Effect.gen(function* () {
    const childId = yield* failedWithChild;
    const trials = t.arm()["trials"];
    yield* t.resume("r1");
    const parent = yield* t.take("r1");
    expect(yield* parent.ask(child("part"))).toEqual({ state: "waiting" });
    // A call the worker sent again starts nothing more.
    expect(yield* parent.ask(child("part"))).toEqual({ state: "waiting" });
    expect(yield* parent.waitFor("part")).toBe("sleeping");
    expect(yield* lastChildOf("r1", "part")).toBe(childId);
    expect(yield* t.journal(childId)).toEqual(["film:completed", "upload:forgotten"]);
    const part = yield* t.take(childId);
    yield* part.step("upload");
    expect(yield* part.finish(ok("clip"))).toBe("passed");
    const told = yield* t.take("r1");
    expect(yield* told.ask(child("part"))).toEqual({ state: "ready", outcome: ok("clip") });
    expect(yield* told.finish()).toBe("passed");
    // Each of the two runs is one trial of the arm, however often it was resumed.
    expect([trials, t.arm()]).toEqual([2, { trials: 2, successes: 2, reward_sum: 2 }]);
    expect((yield* t.deps.runHierarchy.listActivities("r1", "part")).flatMap(({ child_run_id, status }) => (child_run_id === childId ? [status] : []))).toEqual(["failed", "completed"]);
  })));

  // @spec INV-DUR-059
  it("gives its value to the parent when it was resumed first, whether it has passed by then or not", () => Effect.runPromise(Effect.gen(function* () {
    for (const isDone of [true, false]) {
      const childId = yield* failedWithChild;
      yield* t.resume(childId);
      const mended = yield* t.take(childId);
      yield* mended.step("upload");
      if (isDone) yield* mended.finish(ok("clip"));
      yield* t.resume("r1");
      const parent = yield* t.take("r1");
      yield* parent.ask(child("part"));
      yield* parent.waitFor("part");
      if (isDone) yield* (yield* t.take(childId)).finish(ok("clip"));
      else yield* mended.finish(ok("clip"));
      expect(yield* (yield* t.take("r1")).ask(child("part"))).toEqual({ state: "ready", outcome: ok("clip") });
      expect(yield* lastChildOf("r1", "part")).toBe(childId);
      expect(yield* t.journal(childId)).toEqual(["film:completed", "upload:forgotten", "upload:completed"]);
    }
  })));

  // @spec INV-DUR-059
  it.each([cancelRun, terminateRun])("goes on after its parent's end had stopped it, and so does a child of its own", (end) => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(child("part"));
    yield* run.waitFor("part");
    const childId = yield* lastChildOf("r1", "part");
    const part = yield* t.take(childId);
    yield* part.step("film", "clip");
    yield* part.ask(child("sound"));
    yield* part.waitFor("sound");
    const below = yield* lastChildOf(childId, "sound");
    const sound = yield* t.take(below);
    yield* sound.step("voice");
    yield* sound.ask(signal("go"));
    yield* sound.waitFor("go");
    yield* end.run(t.deps, { runId: "r1", actor: "alice", reason: "stop" });
    expect([t.runRow(childId).status, t.runRow(below).status]).toEqual(["cancelled", "cancelled"]);
    later(1000);

    yield* t.resume("r1");
    yield* (yield* t.take("r1")).ask(child("part"));
    expect(yield* lastChildOf("r1", "part")).toBe(childId);
    yield* (yield* t.take(childId)).ask(child("sound"));
    expect(yield* lastChildOf(childId, "sound")).toBe(below);
    expect((yield* t.journal(childId)).at(0)).toBe("film:completed");
    expect((yield* t.journal(below)).at(0)).toBe("voice:completed");
  })));

  // @spec INV-DUR-059
  it("goes on when its parent is resumed before the child's worker has stopped it", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(child("part"));
    yield* run.waitFor("part");
    const childId = yield* lastChildOf("r1", "part");
    const part = yield* t.take(childId);
    yield* part.step("film", "clip");
    yield* part.startStep("upload");
    yield* cancelRun.run(t.deps, { runId: "r1", actor: "alice", reason: "stop" });
    expect(t.runRow(childId).status).toBe("running");
    yield* t.resume("r1");
    const parent = yield* t.take("r1");
    yield* parent.ask(child("part"));
    yield* parent.waitFor("part");
    // Its worker had been told to stop, and says that it has.
    yield* part.stopStep("upload", 7).pipe(Effect.ignore);
    yield* part.finish(failed("cancelled")).pipe(Effect.ignore);
    const again = yield* t.take(childId);
    expect(yield* t.journal(childId)).toEqual(["film:completed", "upload:forgotten"]);
    yield* again.step("upload");
    yield* again.finish(ok("clip"));
    expect(t.spendOf(childId)).toBe(7);
    expect(yield* (yield* t.take("r1")).ask(child("part"))).toEqual({ state: "ready", outcome: ok("clip") });
  })));

  /** The child that the resumed parent gets when it asks for one with this input. */
  const childAgain = Effect.fnUntraced(function* (n: number) {
    const parent = yield* t.take("r1");
    yield* parent.step("write");
    expect(yield* parent.ask({ ...child("part"), input: { n } })).toEqual({ state: "waiting" });
    return yield* lastChildOf("r1", "part");
  });

  // @spec INV-DUR-059
  it("is another one when the run is sent back to a step before it, or asks for something else", () => Effect.runPromise(Effect.gen(function* () {
    const first = yield* failedWithChild;
    yield* t.resume("r1", "write");
    expect(yield* childAgain(1)).not.toBe(first);

    const second = yield* failedWithChild;
    yield* t.resume("r1");
    expect(yield* childAgain(2)).not.toBe(second);

    // The parent was cancelled first, and sent back after that.
    yield* reopen(NEVER_SLOWS);
    const run = yield* t.begin("r2");
    yield* run.ask(child("part"));
    yield* run.waitFor("part");
    const third = yield* lastChildOf("r2", "part");
    yield* cancelRun.run(t.deps, { runId: "r2", actor: "alice", reason: "stop" });
    later(1000);
    yield* t.resume("r2", "write");
    yield* (yield* t.take("r2")).ask(child("part"));
    expect(yield* lastChildOf("r2", "part")).not.toBe(third);
  })));

  // @spec INV-DUR-059
  it.each([
    ["goes on when a resume has a note and names no step, though the workflow had got over a failed step before it", undefined, true],
    ["is another one when a resume names a step before it that had failed", "check", false],
  ] as const)("%s", (_, fromStage, isSame) => Effect.runPromise(Effect.gen(function* () {
    yield* reopen(NEVER_SLOWS);
    const run = yield* t.begin("r1");
    yield* run.startStep("check");
    yield* run.finishStep("check", failed("off"));
    yield* run.ask(child("part"));
    yield* run.waitFor("part");
    const first = yield* lastChildOf("r1", "part");
    yield* (yield* t.take(first)).finish(failed("no_key"));
    yield* (yield* t.take("r1")).finish(failed("no_key"));
    later(1000);
    yield* resumeRun.run(t.deps, { runId: "r1", note: "The key is there", ...(fromStage ? { fromStage } : {}) });
    const again = yield* t.take("r1");
    yield* again.step("check");
    yield* again.ask(child("part"));
    expect((yield* lastChildOf("r1", "part")) === first).toBe(isSame);
  })));

  // @spec INV-DUR-059
  it.each([
    ["past a child whose failure the workflow got over", failed("no_key"), "write"],
    ["to a child that passed", ok("clip"), "part"],
  ])("is another one when a reviewer sends the run back %s", (_, outcome, rewindToStage) => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(child("part"));
    yield* run.waitFor("part");
    const first = yield* lastChildOf("r1", "part");
    yield* (yield* t.take(first)).finish(outcome);
    const told = yield* t.take("r1");
    yield* told.ask(child("part"));
    yield* told.ask(review("ok"));
    yield* told.waitFor("ok");
    yield* t.decide("r1", "ok", "rewind", { rewindToStage, note: "again" });
    expect(yield* childAgain(1)).not.toBe(first);
  })));

  // @spec INV-DUR-059
  it("is another one when an operator names the wait itself while it is still open", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(child("part"));
    yield* run.waitFor("part");
    const first = yield* lastChildOf("r1", "part");
    yield* t.resume("r1", "part");
    expect(t.runRow(first).status).toBe("cancelled");
    expect(yield* childAgain(1)).not.toBe(first);
  })));

  // @spec INV-DUR-059
  it.each([
    ["its history was deleted", "UPDATE factory_runs SET history_pruned_at = 'then' WHERE id = ?"],
    ["no worker has its workflow any more", "UPDATE factory_runs SET manifest_json = json_set(manifest_json, '$.workflow.version', 99) WHERE id = ?"],
  ])("is another one when it cannot go on: %s", (_, change) => Effect.runPromise(Effect.gen(function* () {
    const first = yield* failedWithChild;
    t.db.raw.prepare(change).run(first);
    yield* t.resume("r1");
    expect(yield* childAgain(1)).not.toBe(first);
    expect(t.runRow(first).status).toBe("failed");
  })));

  // @spec INV-DISPATCH-108
  it("is told of when it ends, though another one takes its place", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(child("part"));
    yield* run.waitFor("part");
    const first = yield* lastChildOf("r1", "part");
    yield* (yield* t.take(first)).startStep("upload");
    yield* cancelRun.run(t.deps, { runId: "r1", actor: "alice", reason: "stop" });
    yield* t.resume("r1");
    // No worker has its workflow any more, so nothing goes on with it, and its worker has yet to stop it.
    t.db.raw.prepare("UPDATE factory_runs SET manifest_json = json_set(manifest_json, '$.workflow.version', 99) WHERE id = ?").run(first);
    const told: Array<string> = [];
    t.deps.bus.subscribe(({ type, payload }) => type === "run.status" && told.push(`${payload["runId"]} ${payload["status"]}`));
    yield* (yield* t.take("r1")).ask(child("part"));
    expect(yield* lastChildOf("r1", "part")).not.toBe(first);
    expect(t.runRow(first).status).toBe("cancelled");
    expect(told).toContain(`${first} cancelled`);
  })));
});

describe("several waits", () => {
  // @spec INV-DUR-017
  it("shows the review, and a timer that comes first wakes the run and withdraws the gate", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(timer("deadline", 60_000));
    yield* run.ask(review("ok"));
    expect(yield* run.waitFor("deadline", "ok")).toBe("waiting-human-review");
    const approvalId = yield* t.gate("r1", "ok");
    later(60_000);
    yield* sweepControlPlane(t.deps, new Date());
    expect(t.runRow("r1").status).toBe("queued");
    expect(yield* t.deps.workflow.listPendingApprovals()).toEqual([]);
    expect(yield* t.code(resolveApproval.run(t.deps, { approvalId, decision: "approved", reviewer: "alice" }))).toBe("conflict");
    const again = yield* t.take("r1");
    expect(yield* again.ask(timer("deadline", 60_000))).toMatchObject({ state: "ready" });
    // The workflow took the timer's branch and never asks for the review again: it does not block the end.
    expect(yield* again.finish()).toBe("passed");
    expect(yield* t.journal("r1")).toEqual(["write:completed", "deadline:completed", "ok:forgotten"]);
  })));

  // @spec INV-WF-086
  it("lets a deadline win that passed before the signal was sent, though nothing had looked at the clock yet", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(timer("deadline", 60_000));
    yield* run.ask(signal("reply"));
    yield* run.waitFor("deadline", "reply");
    // The control plane was off all the while.
    later(3_600_000);
    const sent = yield* t.send("r1", "reply", "too late");
    expect(sent.nextRunStatus).toBe("queued");
    expect(t.eventsOf("r1", "run_transitioned").at(-1)).toMatchObject({ kind: "wake", reason: "timer_due" });
    yield* t.register("w1");
    expect((yield* (yield* t.take("r1")).open()).finished.map(({ name }) => name)).toEqual(["write", "deadline", "reply"]);
  })));

  // @spec INV-WF-086
  it("still takes a decision that comes by signal when a timer beside the review is due", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(timer("deadline", 60_000));
    yield* run.ask(review("ok"));
    yield* run.waitFor("deadline", "ok");
    later(61_000);
    yield* t.send("r1", "human_approval:ok", { decision: "rewind", reviewer: "bob", rewindToStage: "write", note: "again" });
    expect(yield* t.journal("r1")).toEqual(["write:forgotten", "deadline:forgotten", "ok:forgotten"]);
  })));

  // @spec INV-DUR-017
  it("asks again for a review that a signal overtook", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(review("ok"));
    yield* run.ask(signal("nudge"));
    yield* run.waitFor("ok", "nudge");
    yield* t.send("r1", "nudge", "hurry");
    const again = yield* t.take("r1");
    expect(yield* again.ask(review("ok"))).toEqual({ state: "waiting" });
    expect(yield* again.waitFor("ok")).toBe("waiting-human-review");
    yield* t.decide("r1", "ok", "approved");
    expect(yield* (yield* t.take("r1")).ask(review("ok"))).toMatchObject({ state: "ready" });
  })));

  // @spec INV-WF-014, INV-DUR-017
  it("decides one of two parallel reviews at a time", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(review("text-ok"));
    yield* run.ask(review("image-ok"));
    yield* run.waitFor("text-ok", "image-ok");
    expect(yield* t.deps.workflow.listPendingApprovals()).toHaveLength(2);
    const asked = yield* t.gate("r1", "image-ok");
    yield* t.decide("r1", "text-ok", "approved");
    const again = yield* t.take("r1");
    // Nothing is asked of a person while the run goes on.
    expect(yield* t.deps.workflow.listPendingApprovals()).toEqual([]);
    expect(yield* again.ask(review("text-ok"))).toMatchObject({ state: "ready" });
    expect(yield* again.ask(review("image-ok"))).toEqual({ state: "waiting" });
    expect(yield* again.waitFor("image-ok")).toBe("waiting-human-review");
    const pending = yield* t.deps.workflow.listPendingApprovals();
    expect(pending.map(({ gate_id }) => gate_id)).toEqual(["image-ok"]);
    expect(pending[0]?.id).not.toBe(asked);
    expect(t.db.raw.prepare(`SELECT status FROM approval_gates WHERE id = ?`).get(asked)?.["status"]).toBe("superseded");
  })));

  it("is not woken by a wait the workflow stopped asking for", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(signal("old"));
    yield* run.ask(signal("new"));
    expect(yield* run.waitFor("new")).toBe("sleeping");
    yield* t.send("r1", "old", "x");
    expect(t.runRow("r1").status).toBe("sleeping");
    yield* t.send("r1", "new", "y");
    expect(t.runRow("r1").status).toBe("queued");
  })));

  it("refuses to wait for nothing, for a step, or for a name it never asked for", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    for (const names of [[], ["write"], ["nope"]]) {
      expect(yield* t.code(run.leave({ reason: "waiting", names })), names.join()).toBe("bad_request");
    }
    expect(t.runRow("r1").status).toBe("running");
  })));
});

describe("a failure that a run got over", () => {
  // @spec INV-WF-133
  it.each([
    ["rejected", review("ok"), Effect.suspend(() => t.decide("r1", "ok", "rejected"))],
    ["cancelled", signal("go"), Effect.suspend(() => cancelRun.run(t.deps, { runId: "r1", actor: "alice", reason: "stop" }))],
  ])("is not told as the reason why the run is %s later", (status, wait, end) => Effect.runPromise(Effect.gen(function* () {
    const first = yield* t.begin("r1");
    yield* first.startStep("render");
    yield* first.retry("render", { signature: "http_503", message: "The provider answered 503" });
    expect(t.runRow("r1").last_error).toBe("The provider answered 503");
    later(60_000);
    yield* t.register("w1");
    const second = yield* t.take("r1");
    yield* second.step("render");
    yield* second.ask(wait);
    yield* second.waitFor(wait.name);
    expect(t.runRow("r1").last_error).toBeNull();
    yield* end;
    expect(t.runRow("r1")).toMatchObject({ status, last_error: null });
  })));
});

describe("a step for another worker beside a wait", () => {
  /** Queue a run whose workflow races `wait` against a step that only a worker with a GPU can do. */
  const handedOn = Effect.fnUntraced(function* (wait: Wait) {
    const run = yield* t.begin("r1");
    yield* run.ask(wait);
    expect(yield* run.elsewhere("render", ["gpu"])).toBe("queued");
  });

  // @spec INV-WF-132
  it.each([
    ["a timer rings", timer("late", 1000), Effect.suspend(() => (later(1000), sweepControlPlane(t.deps, new Date())))],
    ["a signal comes", signal("stop"), Effect.suspend(() => t.send("r1", "stop", "now"))],
    ["a child run ends", child("part"), Effect.gen(function* () {
      const childId = (yield* t.entries("r1")).find(({ kind }) => kind === "child")?.childRunId ?? "";
      yield* (yield* t.take(childId)).finish(ok("text"));
    })],
  ])("lets any worker see whether the race is over once %s", (_, wait, answer) => Effect.runPromise(Effect.gen(function* () {
    yield* handedOn(wait);
    const [before] = yield* t.deps.dispatch.unservedRuns(["w1"]);
    expect(before).toMatchObject({ missing: ["gpu"], runIds: ["r1"] });
    yield* answer;
    const again = yield* t.take("r1");
    expect(yield* again.ask(wait)).toMatchObject({ state: "ready" });
    // The race goes on all the same: the step waits for its worker again, and no other is given the run over and over.
    yield* again.elsewhere("render", ["gpu"]);
    expect(yield* t.claim()).toBeNull();
  })));

  // @spec INV-WF-132
  it("lets any worker go on after a wait that the run once slept on as well", () => Effect.runPromise(Effect.gen(function* () {
    const first = yield* t.begin("r1");
    yield* first.ask(signal("go"));
    yield* first.ask(signal("stop"));
    yield* first.waitFor("go", "stop");
    yield* t.send("r1", "go", null);
    yield* (yield* t.take("r1")).elsewhere("render", ["gpu"]);
    expect(yield* t.claim()).toBeNull();
    yield* t.send("r1", "stop", null);
    yield* t.take("r1");
  })));

  // @spec INV-WF-132
  it("does not wait for that worker when an answer came before the run was handed on", () => Effect.runPromise(Effect.gen(function* () {
    const first = yield* t.begin("r1");
    yield* first.ask(timer("late", 1000));
    yield* first.ask(signal("stop"));
    yield* t.send("r1", "stop", null);
    yield* first.leave({ reason: "elsewhere", step: "render", needs: ["gpu"], waits: ["late", "stop"] });
    const second = yield* t.take("r1");
    yield* second.leave({ reason: "elsewhere", step: "render", needs: ["gpu"], waits: ["late"] });
    expect(yield* t.claim()).toBeNull();
  })));

  // @spec INV-WF-132
  it("holds a run that may spend no more today, whatever answers it", () => Effect.runPromise(Effect.gen(function* () {
    const first = yield* t.begin("r1");
    yield* first.ask(signal("stop"));
    yield* first.startStep("render");
    yield* first.retry("render", { signature: "spend_refused:daily", message: "Spent" });
    const { not_before: until } = t.runRow("r1");
    yield* t.send("r1", "stop", null);
    expect(t.runRow("r1").not_before).toBe(until);
    expect(yield* t.claim()).toBeNull();
  })));
});

describe("going back with parallel branches", () => {
  // @spec INV-WF-019
  it("keeps what started before the step finished, and starts waits that came after it again", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.startStep("text");
    yield* run.startStep("image");
    yield* run.finishStep("image", ok("img"));
    yield* run.finishStep("text", ok("txt"));
    yield* run.ask(signal("answer"));
    yield* run.ask(review("ok"));
    yield* run.waitFor("ok", "answer");
    yield* t.decide("r1", "ok", "rewind", { rewindToStage: "text", note: "warmer" });
    expect(yield* t.journal("r1")).toEqual(["write:completed", "text:forgotten", "image:completed", "answer:forgotten", "ok:forgotten"]);
    // A signal sent now waits for the workflow to ask for it again.
    yield* t.send("r1", "answer", "yes");
    const again = yield* t.take("r1");
    expect((yield* again.open()).feedback).toEqual({ step: "text", note: "warmer", previous: "txt" });
    expect(yield* again.ask(signal("answer"))).toEqual({ state: "ready", outcome: ok("yes") });
  })));
});
