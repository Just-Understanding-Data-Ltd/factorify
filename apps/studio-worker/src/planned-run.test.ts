/**
 * Planned runs from push to publish: a real control plane, this worker, and stages that are small
 * programs. Each test reads what an operator would see.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseLanes } from "@tx-agent-kit/application/control-plane/worker";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Enqueued, must, readJson, testServers } from "@factorify/control-plane/test-http";
import { startStudioWorker } from "./index";

const { boot, tempDir } = testServers();
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  vi.unstubAllEnvs();
});

const Run = Schema.Struct({
  run: Schema.Struct({
    status: Schema.String,
    current_stage: Schema.String,
    attempts: Schema.Number,
    rubric_score: Schema.NullOr(Schema.Number),
    cost_millicents: Schema.Number,
    final_artifact_uri: Schema.NullOr(Schema.String),
    last_error: Schema.NullOr(Schema.String),
  }),
});

const OpenApprovals = Schema.Struct({ approvals: Schema.Array(Schema.Struct({ id: Schema.String, run_id: Schema.String })) });

interface Stage {
  readonly id: string;
  readonly kind: string;
  readonly capabilities?: ReadonlyArray<string>;
  readonly timeoutSec?: number;
  readonly rewindTo?: string;
  readonly requireScore?: boolean;
  readonly rework?: { readonly to: string; readonly times?: number };
  readonly run?: { readonly command: ReadonlyArray<string>; readonly artifact?: string } | { readonly agent: { readonly prompt: string; readonly provider?: string } };
}

/** A stage whose command is a little program: `input` is what the worker gave it. */
const node = (body: string): ReadonlyArray<string> => [
  process.execPath,
  "-e",
  `const fs=require("node:fs");const input=JSON.parse(fs.readFileSync(0,"utf8"));${body}`,
];

/** A control plane with one factory made of these stages, and a way to push runs and read them. */
const factory = async (stages: ReadonlyArray<Stage>, rules: object = { approvalMode: "needs_human_approve", autoApproveMinScore: 90 }) => {
  const dir = tempDir();
  const verticals = join(dir, "verticals");
  mkdirSync(join(verticals, "lab"), { recursive: true });
  const plugin = {
    id: "lab",
    name: "Lab",
    version: "1.0.0",
    rubrics: [{ id: "lab-rubric", name: "Lab", version: "1.0.0", passThreshold: 80, criteriaJson: "[]" }],
    factories: [
      {
        id: "lab",
        name: "Lab",
        version: "1.0.0",
        outputType: "text/markdown",
        defaultRubricId: "lab-rubric",
        ...rules,
        stagesJson: JSON.stringify(stages),
      },
    ],
    arms: [{ id: "lab-arm", factoryId: "lab", slug: "lab", status: "active", configJson: JSON.stringify({ tone: "plain" }) }],
  };
  writeFileSync(join(verticals, "lab", "index.mjs"), `export const plugin = ${JSON.stringify(plugin)};\nexport default plugin;\n`);
  writeFileSync(join(dir, "config.toml"), "[retry]\ninitial_interval_sec = 0\nmax_attempts = 3\n");
  const { base } = await boot({ dir, verticalsDir: verticals });
  const post = (path: string, body: object) =>
    fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const read = async (runId: string) => (await readJson(fetch(`${base}/v1/runs/${runId}`), Run)).run;
  return {
    base,
    artifactsRoot: join(dir, "artifacts"),
    read,
    /** Answer the run's open approval. */
    resolve: async (runId: string, answer: object) => {
      const { approvals } = await readJson(fetch(`${base}/v1/approvals`), OpenApprovals);
      const gate = must(approvals.find((open) => open.run_id === runId), "an open approval");
      expect((await post(`/v1/approvals/${gate.id}/resolve`, answer)).status).toBe(200);
    },
    /** Score a run after it finished. */
    score: async (runId: string, value: number) => {
      expect((await post(`/v1/runs/${runId}/metrics`, { metricKey: "score", value, unit: "score", source: "manual" })).status).toBe(201);
    },
    push: async (titles: ReadonlyArray<string>) =>
      (
        await readJson(
          post("/v1/queues/default/push", { factoryId: "lab", armId: "lab-arm", items: titles.map((title) => ({ title, payloadJson: JSON.stringify({ topic: title }) })) }),
          Enqueued,
        )
      ).enqueued,
    until: async (runId: string, status: string) => {
      await vi.waitFor(async () => expect(await read(runId)).toMatchObject({ status }), { timeout: 4_000, interval: 50 });
      return read(runId);
    },
    result: async (runId: string) => {
      const uri = must((await read(runId)).final_artifact_uri, "a published result");
      return readFileSync(uri.replace("file://", ""), "utf8");
    },
  };
};

const work = async (lab: { readonly base: string; readonly artifactsRoot: string }, lanesText: string, workerId = "w1") => {
  const lanes = parseLanes(lanesText);
  if (!lanes.ok) throw new Error(lanes.message);
  const dir = tempDir();
  const handle = await Effect.runPromise(
    startStudioWorker({
      controlPlaneUrl: lab.base,
      bearerToken: "",
      workerId,
      hostSlug: workerId,
      name: workerId,
      lanes: lanes.lanes,
      unplannedRuns: false,
      pollIntervalMs: 50,
      heartbeatIntervalMs: 60_000,
      shutdownGraceMs: 100,
      completeRetryBaseMs: 10,
      runtime: { artifactsRoot: lab.artifactsRoot, remotionCacheDir: join(dir, "remotion"), scratchDir: join(dir, "scratch") },
    }),
  );
  stops.push(() => Effect.runPromise(handle.stop()));
  return handle;
};

const draft: Stage = { id: "draft", kind: "generate", run: { command: node(`process.stdout.write("Draft of "+input.input.topic+" ("+input.arm.tone+")"+(input.review?" after: "+input.review:""))`) } };
const score = (value: string): Stage => ({ id: "check", kind: "eval", run: { command: node(`process.stdout.write(JSON.stringify({score:${value},blockers:0}))`) } });

describe("a planned run", () => {
  // @spec INV-STAGE-001, INV-STAGE-005
  it("goes through its stages, each given what the earlier ones made, and publishes the last work", async () => {
    const lab = await factory([
      draft,
      { id: "polish", kind: "generate", run: { command: node(`process.stdout.write(input.results[0].output.toUpperCase())`) } },
      score("95"),
    ]);
    const [runId = ""] = await lab.push(["tea"]);
    await work(lab, "agent=2");
    const run = await lab.until(runId, "passed");
    expect(run).toMatchObject({ rubric_score: 95, attempts: 1 });
    expect(await lab.result(runId)).toBe("DRAFT OF TEA (PLAIN)");
  });

  // @spec INV-STAGE-005, INV-STAGE-009
  it("passes without a score when a check gives none, and is scored later by a metric", async () => {
    const lab = await factory([draft, { id: "check", kind: "eval", run: { command: node(`process.stdout.write("looks fine")`) } }]);
    const [runId = ""] = await lab.push(["tea"]);
    await work(lab, "agent=1");
    expect(await lab.until(runId, "passed")).toMatchObject({ rubric_score: null, last_error: null });
    await lab.score(runId, 72);
    expect(await lab.read(runId)).toMatchObject({ status: "passed", rubric_score: 72 });
  });

  // @spec INV-STAGE-009
  it("fails when a check that has to give a score gives none", async () => {
    const lab = await factory([draft, { id: "check", kind: "eval", requireScore: true, run: { command: node(`process.stdout.write("looks fine")`) } }]);
    const [runId = ""] = await lab.push(["tea"]);
    await work(lab, "agent=1");
    expect((await lab.until(runId, "failed")).last_error).toContain("a score from 0 to 100");
  });

  // @spec INV-STAGE-009
  it("approves itself without a score, unless the factory names a score to reach", async () => {
    const review: Stage = { id: "review", kind: "human-review" };
    const open = await factory([draft, review], { approvalMode: "auto_approve" });
    const [passes = ""] = await open.push(["tea"]);
    await work(open, "agent=1");
    await open.until(passes, "passed");
    const strict = await factory([draft, review], { approvalMode: "auto_approve", autoApproveMinScore: 90 });
    const [waits = ""] = await strict.push(["tea"]);
    await work(strict, "agent=1", "w2");
    await strict.until(waits, "waiting-human-review");
  });

  // @spec INV-STAGE-005
  it("fails below the pass mark, saying so", async () => {
    const lab = await factory([draft, score("60")]);
    const [runId = ""] = await lab.push(["tea"]);
    await work(lab, "agent=1");
    expect((await lab.until(runId, "failed")).last_error).toContain("scored 60");
  });

  // @spec INV-STAGE-006
  it("waits for a reviewer, reworks what they send back, and publishes once approved", async () => {
    const lab = await factory([draft, score("85"), { id: "review", kind: "human-review", rewindTo: "draft" }]);
    const [runId = ""] = await lab.push(["tea"]);
    await work(lab, "agent=1");
    await lab.until(runId, "waiting-human-review");
    await lab.resolve(runId, { decision: "rewind", reviewer: "sam", note: "say more" });
    await vi.waitFor(async () => expect((await lab.read(runId)).attempts).toBe(2), { timeout: 4_000 });
    await lab.until(runId, "waiting-human-review");
    await lab.resolve(runId, { decision: "approved", reviewer: "sam" });
    await lab.until(runId, "passed");
    expect(await lab.result(runId)).toBe("Draft of tea (plain) after: say more");
  });

  // @spec INV-STAGE-004
  it("goes back to rework what a check turned down, told why, before any later stage starts", async () => {
    const lab = await factory([
      { id: "draft", kind: "generate", run: { command: node(`process.stdout.write(input.review?"better":"weak")`) } },
      {
        id: "check",
        kind: "eval",
        rework: { to: "draft", times: 1 },
        run: { command: node(`process.stdout.write(JSON.stringify(input.results[0].output==="better"?{score:90}:{score:20,why:"too weak"}))`) },
      },
      { id: "make", kind: "generate", run: { command: node(`fs.appendFileSync("made.log","x");process.stdout.write(input.results[0].output+" made "+fs.readFileSync("made.log","utf8"))`) } },
    ]);
    const [runId = ""] = await lab.push(["tea"]);
    await work(lab, "agent=1");
    expect(await lab.until(runId, "passed")).toMatchObject({ rubric_score: 90 });
    expect(await lab.result(runId)).toBe("better made x");
  });

  // @spec INV-STAGE-004
  it("stops at a check that still turns the work down once its reworks are used up", async () => {
    const lab = await factory([
      { id: "draft", kind: "generate", run: { command: node(`process.stdout.write("weak")`) } },
      { id: "check", kind: "eval", rework: { to: "draft", times: 2 }, run: { command: node(`process.stdout.write(JSON.stringify({score:20}))`) } },
      { id: "make", kind: "generate", run: { command: node(`process.stdout.write("made")`) } },
    ]);
    const [runId = ""] = await lab.push(["tea"]);
    await work(lab, "agent=1");
    const run = await lab.until(runId, "failed");
    expect(run.last_error).toContain("scored 20");
    expect(run).toMatchObject({ attempts: 3, current_stage: "check" });
  });

  it("publishes the file a stage wrote, which a later stage can read", async () => {
    const lab = await factory([
      { id: "make", kind: "render", run: { command: node(`fs.writeFileSync("page.md","# "+input.title);process.stdout.write("made")`), artifact: "page.md" } },
      { id: "check", kind: "eval", run: { command: node(`process.stdout.write(JSON.stringify({score:fs.readFileSync("page.md","utf8")==="# tea"?100:0}))`) } },
    ]);
    const [runId = ""] = await lab.push(["tea"]);
    await work(lab, "agent=1");
    await lab.until(runId, "passed");
    expect(await lab.result(runId)).toBe("# tea");
  });

  // @spec INV-STAGE-002
  it("repeats only the stage that failed for now, and counts what each stage spent", async () => {
    const lab = await factory([
      { id: "paid", kind: "generate", run: { command: node(`fs.appendFileSync("paid.log","x");process.stdout.write(JSON.stringify({text:"hello",costMillicents:250,providerId:"voice"}))`) } },
      { id: "flaky", kind: "generate", run: { command: node(`if(!fs.existsSync("tried")){fs.writeFileSync("tried","");process.exit(75)}process.stdout.write(fs.readFileSync("paid.log","utf8"))`) } },
    ]);
    const [runId = ""] = await lab.push(["tea"]);
    await work(lab, "agent=1");
    const run = await lab.until(runId, "passed");
    expect(run).toMatchObject({ attempts: 2, cost_millicents: 250 });
    expect(await lab.result(runId)).toBe("x");
  });

  it("fails with what the command wrote to stderr", async () => {
    const lab = await factory([{ id: "make", kind: "generate", run: { command: node(`process.stderr.write("no paper left");process.exit(3)`) } }]);
    const [runId = ""] = await lab.push(["tea"]);
    await work(lab, "agent=1");
    expect((await lab.until(runId, "failed")).last_error).toContain("no paper left");
  });

  // @spec INV-STAGE-003
  it("stops trying a stage that keeps failing once its attempts are used up", async () => {
    const lab = await factory([{ id: "make", kind: "generate", run: { command: node(`fs.appendFileSync("tries","x");process.exit(75)`) } }]);
    const [runId = ""] = await lab.push(["tea"]);
    await work(lab, "agent=1");
    const run = await lab.until(runId, "failed");
    expect(run).toMatchObject({ attempts: 3 });
  });

  it("asks an agent on the worker's own login and hands its answer on", async () => {
    const bin = tempDir();
    writeFileSync(
      join(bin, "claude"),
      ["#!/bin/sh", 'if [ "$1" = "auth" ]; then exit 1; fi', "q=$(cat)", `printf '{"type":"result","result":"Answer to: %s"}\\n' "$q"`].join("\n"),
    );
    chmodSync(join(bin, "claude"), 0o755);
    vi.stubEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
    const lab = await factory([
      { id: "ask", kind: "generate", run: { agent: { prompt: "Write about {{input.topic}}" } } },
      { id: "keep", kind: "generate", run: { command: node(`process.stdout.write(input.results[0].output)`) } },
    ]);
    const [runId = ""] = await lab.push(["tea"]);
    await work(lab, "agent=1");
    await lab.until(runId, "passed");
    expect(await lab.result(runId)).toBe("Answer to: Write about tea");
  });
});

describe("lanes", () => {
  const slow = (lane: string): Stage => ({
    id: lane,
    kind: "generate",
    capabilities: [lane],
    run: {
      command: node(
        `const log=process.env.LANE_LOG;fs.appendFileSync(log,"${lane}+ ");setTimeout(()=>{fs.appendFileSync(log,"${lane}- ");process.stdout.write("ok")},300)`,
      ),
    },
  });
  /** The most stages of a lane that ran at once. */
  const peak = (log: string, lane: string): number => {
    let now = 0;
    let most = 0;
    for (const mark of log.split(" ")) {
      if (mark === `${lane}+`) most = Math.max(most, (now += 1));
      if (mark === `${lane}-`) now -= 1;
    }
    return most;
  };

  // @spec INV-STAGE-007
  it("never run more than their slots, while other lanes carry on beside them", async () => {
    const log = join(tempDir(), "lanes.log");
    vi.stubEnv("LANE_LOG", log);
    const lab = await factory([slow("agent"), slow("gpu")]);
    const runs = await lab.push(["a", "b", "c", "d"]);
    await work(lab, "agent=4,gpu=1");
    for (const runId of runs) await lab.until(runId, "passed");
    const marks = readFileSync(log, "utf8");
    expect(peak(marks, "gpu")).toBe(1);
    expect(peak(marks, "agent")).toBeGreaterThan(1);
  });

  // @spec INV-STAGE-007
  it("hand a run on to the worker that has what its next stage needs", async () => {
    const log = join(tempDir(), "lanes.log");
    vi.stubEnv("LANE_LOG", log);
    const lab = await factory([slow("agent"), slow("gpu")]);
    const [runId = ""] = await lab.push(["a"]);
    await work(lab, "agent=1", "desk");
    await vi.waitFor(async () => expect(await lab.read(runId)).toMatchObject({ status: "queued", current_stage: "gpu" }), { timeout: 4_000 });
    await work(lab, "gpu=1", "studio");
    await lab.until(runId, "passed");
    expect(existsSync(log)).toBe(true);
  });
});
