/** `factorify worker start` as a process of its own, against a real control plane. */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeClaude, linesOf, openLab, WORKER_TOKEN } from "@factorify/worker/testing";
import { tempDir } from "@factorify/testing/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

const CLI = fileURLToPath(new URL("./factorify-cli.ts", import.meta.url));

const killing: Array<() => Promise<object>> = [];
afterEach(async () => {
  for (const kill of killing.splice(0)) await kill();
});

/** The command as a service manager runs it, with no settings and no login of this machine. */
const spawnWorker = (url: string, verticals: string, name: string, more: Readonly<Record<string, string>> = {}) => {
  const home = tempDir();
  const worker = spawn(process.execPath, ["--import", "tsx", CLI, "worker", "start", "--name", name, "--queues", "agent-bridge=2"], {
    env: {
      PATH: process.env["PATH"],
      HOME: home,
      FACTORIFY_URL: url,
      FACTORIFY_CONFIG_PATH: join(home, "config.toml"),
      FACTORIFY_VERTICALS_DIR: verticals,
      FACTORIFY_WORKER_TOKEN: WORKER_TOKEN,
      ...more,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const ready = new Promise<void>((resolve) => {
    const read = (chunk: Buffer) => {
      output += chunk.toString();
      if (/^Worker .* takes /m.test(output)) resolve();
    };
    worker.stdout.on("data", read);
    worker.stderr.on("data", read);
  });
  const ended = new Promise<{ readonly code: number | null; readonly output: string }>((resolve) => worker.once("close", (code) => resolve({ code, output })));
  /** Answers with how it ended. */
  const kill = (signal: "SIGKILL" | "SIGTERM" | "SIGINT") => {
    worker.kill(signal);
    return ended;
  };
  killing.push(() => kill("SIGKILL"));
  /** From now on nothing it prints can be written. */
  const closeOutput = () => {
    for (const from of [worker.stdout, worker.stderr]) from.destroy();
  };
  return { ready, ended, kill, closeOutput };
};

/** Start the command, and answer once it takes work. */
const startWorker = async (url: string, verticals: string, name: string, more: Readonly<Record<string, string>> = {}) => {
  const worker = spawnWorker(url, verticals, name, more);
  await Promise.race([worker.ready, worker.ended.then(({ output }) => Promise.reject(new Error(`The worker ended: ${output}`)))]);
  return worker;
};

describe("factorify worker start, as a process", () => {
  // @spec INV-WF-003
  it("killed during parallel steps, leaves a run that another worker takes on, repeating only what had not finished", async () => {
    const verticals = fileURLToPath(new URL("./test-verticals", import.meta.url));
    const dir = tempDir();
    const did = join(dir, "did");
    const go = join(dir, "go");
    const lab = await openLab(verticals);
    await lab.push("crashes", "run_crash", { did, go });
    const first = await startWorker(lab.base, verticals, "first");
    await vi.waitFor(async () => expect([...(await lab.journal("run_crash"))].sort()).toEqual(["quick: completed", "slow-1: running", "slow-2: running"]), {
      timeout: 20_000,
    });
    await vi.waitFor(() => expect([...linesOf(did)].sort()).toEqual(["quick", "slow-1", "slow-2"]), { timeout: 20_000 });
    await first.kill("SIGKILL");
    // Nobody told the control plane, so the run stays leased until the lease runs out.
    expect(await lab.view("run_crash")).toMatchObject({ status: "running", attempts: 1 });
    await startWorker(lab.base, verticals, "second");
    await lab.lapse("run_crash");
    await vi.waitFor(() => expect(linesOf(did)).toHaveLength(5), { timeout: 20_000 });
    writeFileSync(go, "");
    await lab.until("run_crash", "passed");
    expect([...linesOf(did)].sort()).toEqual(["last", "quick", "slow-1", "slow-1", "slow-2", "slow-2"]);
    expect((await lab.entry("run_crash", "quick")).attempt).toBe(1);
    expect((await lab.entry("run_crash", "last")).attempt).toBe(2);
  }, 90_000);

  // @spec INV-DISPATCH-084
  it("killed, leaves none of its programs running beside those of the next worker", async () => {
    const verticals = fileURLToPath(new URL("./test-verticals", import.meta.url));
    const dir = tempDir();
    const did = join(dir, "did");
    const lab = await openLab(verticals);
    await lab.push("crashes", "run_orphans", { did, go: join(dir, "go") });
    const worker = await startWorker(lab.base, verticals, "first");
    await vi.waitFor(() => expect(linesOf(did)).toHaveLength(3), { timeout: 20_000 });
    const programs = () => spawnSync("pgrep", ["-f", did], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
    // For a moment there is one more: the step that is just ending, or a shell that is about to become its `sleep`.
    await vi.waitFor(() => expect(programs()).toHaveLength(2), { timeout: 10_000 });
    await worker.kill("SIGKILL");
    await vi.waitFor(() => expect(programs()).toEqual([]), { timeout: 10_000 });
  }, 90_000);

  // @spec INV-DISPATCH-059
  it("blocked by the code of one workflow, loses all its runs to other workers, until the run that blocks is given up", async () => {
    const verticals = fileURLToPath(new URL("./test-verticals", import.meta.url));
    const dir = tempDir();
    const [did, go, blocked] = [join(dir, "did"), join(dir, "go"), join(dir, "blocked")];
    const lab = await openLab(verticals, { config: "[retry]\ninitial_interval_sec = 0\nmax_attempts = 2\n" });
    await lab.post("/v1/queues", { id: "calm" });
    await lab.post("/v1/queues/calm/push", { factoryId: "crashes", items: [{ runId: "run_calm", title: "Calm", payloadJson: JSON.stringify({ did, go }) }] });
    await startWorker(lab.base, verticals, "first");
    await vi.waitFor(() => expect(linesOf(did)).toHaveLength(3), { timeout: 20_000 });
    await lab.push("crashes", "run_blocks", { did: blocked, go, blocks: true });
    const blocks = (times: number) =>
      vi.waitFor(async () => {
        expect(linesOf(blocked)).toEqual(["blocks"]);
        expect(await lab.journal("run_blocks")).toEqual(["blocks: completed"]);
        expect(await lab.view("run_blocks")).toMatchObject({ status: "running", attempts: times });
      }, { timeout: 20_000 });
    await blocks(1);
    await lab.post("/v1/queues/calm/pause", {});
    await lab.lapse("run_calm");
    await lab.lapse("run_blocks");
    expect([await lab.view("run_calm"), await lab.view("run_blocks")]).toMatchObject([{ status: "queued" }, { status: "queued" }]);

    await startWorker(lab.base, verticals, "second");
    await blocks(2);
    await lab.lapse("run_blocks");
    expect(await lab.view("run_blocks")).toMatchObject({ status: "failed", last_error: "max_attempts_exceeded" });

    writeFileSync(go, "");
    await lab.post("/v1/queues/calm/resume", {});
    await startWorker(lab.base, verticals, "third");
    await lab.until("run_calm", "passed");
  }, 90_000);

  // @spec INV-DISPATCH-117
  it("blocked by the code of a workflow, ends itself after a while, so that its service manager starts it again", async () => {
    const verticals = fileURLToPath(new URL("./test-verticals", import.meta.url));
    const dir = tempDir();
    const lab = await openLab(verticals);
    const worker = await startWorker(lab.base, verticals, "stuck", { FACTORIFY_BLOCKED_MS: "3000" });
    await lab.push("crashes", "run_stuck", { did: join(dir, "did"), go: join(dir, "go"), blocks: true });
    const { code, output } = await worker.ended;
    expect(code).toBeNull();
    expect(output).toContain("has blocked this worker for 3 s, so it ends itself");
  }, 60_000);

  it("told to stop by its service manager, hands back its run and ends well", async () => {
    const verticals = fileURLToPath(new URL("./test-verticals", import.meta.url));
    const dir = tempDir();
    const did = join(dir, "did");
    const lab = await openLab(verticals);
    await lab.push("crashes", "run_stopped", { did, go: join(dir, "go") });
    const worker = await startWorker(lab.base, verticals, "first");
    await vi.waitFor(() => expect(linesOf(did)).toHaveLength(3), { timeout: 20_000 });
    const { code, output } = await worker.kill("SIGTERM");
    expect(code).toBe(0);
    expect(output).toContain("Worker stopped");
    // Another worker need not wait for the lease to run out.
    expect(await lab.view("run_stopped")).toMatchObject({ status: "queued" });
    expect((await (await startWorker(lab.base, verticals, "second")).kill("SIGINT")).code).toBe(0);
  }, 90_000);

  // @spec INV-DISPATCH-101
  it("goes on with its work when its log cannot be written", async () => {
    const dir = tempDir();
    const go = join(dir, "go");
    writeFileSync(go, "");
    const verticals = fileURLToPath(new URL("./test-verticals", import.meta.url));
    const lab = await openLab(verticals);
    const worker = spawnWorker(lab.base, verticals, "unheard");
    // Before it says that it takes work.
    worker.closeOutput();
    await lab.push("crashes", "run_unheard", { did: join(dir, "did"), go });
    await lab.until("run_unheard", "passed");
    expect((await worker.kill("SIGTERM")).code).toBe(0);
  }, 60_000);

  it("started before its control plane, ends with 1 and says why, so that its service manager starts it again", async () => {
    const verticals = fileURLToPath(new URL("./test-verticals", import.meta.url));
    const { code, output } = await spawnWorker("http://127.0.0.1:1", verticals, "early").ended;
    expect(code).toBe(1);
    expect(output).toContain("Worker not started: No control plane answers at http://127.0.0.1:1");
  }, 30_000);

  it("carries the example from the queue to the article a person approved", async () => {
    const asked = fakeClaude(`
      const good = asked.includes("Second go");
      const judged = (id) => ({ id, score: good || id !== "reader_clarity" ? 100 : 40, passed: good || id !== "reader_clarity", evidence: good ? "Clear" : "Say why it matters" });
      if (asked.includes("Judge the article")) return JSON.stringify({ criteria: ["fact_accuracy", "reader_clarity", "zero_slop"].map(judged) });
      if (asked.includes("List the facts")) return JSON.stringify({ facts: ["The moon pulls the sea."] });
      return asked.includes("Say why it matters") ? "# Second go" : "# First go";`);
    // The folder as a deployment has it, but without whatever else is in this checkout.
    const verticals = tempDir();
    symlinkSync(fileURLToPath(new URL("../../../verticals/example", import.meta.url)), join(verticals, "example"));
    const lab = await openLab(verticals);
    await lab.push("example-editorial", "run_article", {}, "Why tides turn");
    await startWorker(lab.base, verticals, "writer");
    await lab.until("run_article", "waiting-human-review");
    expect(linesOf(asked)).toHaveLength(5);
    expect(linesOf(asked)[1]).toContain('titled \\"Why tides turn\\"');
    await lab.review("run_article", { decision: "approved" });
    await lab.until("run_article", "passed");
    expect(await lab.journal("run_article")).toEqual(
      ["research", "draft-1", "eval-1", "draft-2", "eval-2", "human-review", "publish"].map((name) => `${name}: completed`),
    );
    // The score is calculated from the criteria and their weights in the factory's rubric.
    expect(await lab.entry("run_article", "eval-1")).toMatchObject({ score: 82.9, outcome: { value: { note: "Clear reader-first explanation: Say why it matters" } } });
    const article = "# Second go\n";
    const sha256 = createHash("sha256").update(article).digest("hex");
    expect(await lab.download("run_article", sha256)).toBe(article);
    const { artifact } = await lab.entry("run_article", "publish");
    expect(artifact?.sha256).toBe(sha256);
    expect(artifact?.uri).toMatch(/\/publish-article-\w+\.md$/);
  }, 90_000);
});
