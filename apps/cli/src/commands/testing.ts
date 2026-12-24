/** A control plane with the factory `example-editorial`, a worker that moves its runs along, and the CLI pointed at it. */
import { articleWorker, boot, postJson } from "@factorify/control-plane/testing";
import { must } from "@factorify/testing/testing";
import { runFactorifyCli } from "../factorify-cli";
import type { Machine } from "../machine/machine";
import type { Settings } from "../machine/processes";

export const VERSION = "1.4.0+0a1b2c3";

/** What took a few seconds on a busy machine took a moment. */
export const inAMoment = (text: string): string => text.replace(/\b[1-9] seconds?\b/g, "a moment");

/** The CLI on a machine, whose shell has these settings. Everything that is typed begins with `first`. */
export const cliOn = (machine: Machine, env: Settings, ...first: ReadonlyArray<string>) => {
  /** A command under way: what it printed so far, and how it ends. */
  const running = (...rest: ReadonlyArray<string>) => {
    const stopping = new AbortController();
    const lines: Array<string> = [];
    const done = runFactorifyCli([...first, ...rest], { machine, env, print: (line) => void lines.push(line), stop: stopping.signal });
    return { lines, done, stop: () => stopping.abort() };
  };
  const cli = async (...rest: ReadonlyArray<string>) => {
    const { lines, done } = running(...rest);
    return { ...(await done), lines };
  };
  return { running, cli };
};

/** The control plane, closed with the test. */
export const open = async (options: Parameters<typeof boot>[0] = {}) => {
  const plane = await boot({ version: VERSION, ...options });
  const { base } = plane;
  const cli = async (...argv: ReadonlyArray<string>) => {
    const { exitCode, stdout, stderr } = await runFactorifyCli(argv, { baseUrl: base });
    return { exitCode, stdout: inAMoment(stdout), stderr: inAMoment(stderr) };
  };
  const post = async (path: string, body: object) => {
    const response = await postJson(`${base}${path}`, body);
    if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  };
  const push = (runId: string, title = runId) =>
    post("/v1/queues/default/push", { factoryId: "example-editorial", items: [{ runId, title, payloadJson: "{}" }] });

  /** A worker that is online and has the workflow of every run here. */
  const worker = async (workerId = "w1", host = "studio", version = VERSION) => {
    await post("/v1/workers/register", { workerId, hostSlug: host, name: workerId, capabilities: [], workflows: ["article@1"], maxConcurrency: 3, version });
    const { claim } = articleWorker(base, workerId);
    /** Claims the next run, for the calls of that attempt. */
    const take = async () => {
      const job = must(await claim(), "a run to claim");
      const at = (path: string, body: object) => post(`/v1/workers/${workerId}/${path}`, { runId: job.id, attempt: job.attempts, ...body });
      const start = (name: string, kind: "step" | "eval" = "step") => at("start-step", { name, kind });
      const finish = (name: string, more: object) => at("finish-step", { name, kind: "step", durationMs: 40_000, ...more });
      return {
        runId: job.id,
        start,
        finish,
        step: async (name: string) => {
          await start(name);
          await finish(name, { outcome: { ok: true, value: name } });
        },
        judge: async (name: string, score: number, blockers = 0) => {
          await start(name, "eval");
          await finish(name, { kind: "eval", outcome: { ok: true, value: { score } }, score, blockers });
        },
        /** Ask a person to decide each of these, and be put down for it. */
        askFor: async (...names: ReadonlyArray<string>) => {
          for (const name of names) await at("ask-wait", { wait: { kind: "review", name } });
          await at("leave-run", { because: { reason: "waiting", names } });
        },
        retry: (step: string, error: object) => at("leave-run", { because: { reason: "retry", step, error } }),
        end: (outcome: object = { ok: true, value: "done" }) => at("finish-run", { outcome }),
      };
    };
    return { take };
  };
  return { ...plane, cli, push, post, worker };
};
