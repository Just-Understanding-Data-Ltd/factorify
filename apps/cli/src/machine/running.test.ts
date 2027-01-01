/** Services as their control plane sees them. The control planes here are real ones, and answer over HTTP. */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { must, writeFiles } from "@factorify/testing/testing";
import { describe, expect, it, vi } from "vitest";
import { inAMoment, open } from "../commands/testing";
import { makeControlPlane } from "../control-plane";
import type { Machine } from "./machine";
import type { Role, Settings } from "./processes";
import { bringUp, drain, resume, type Running, runningOf, untilIdle } from "./running";
import { type KnownService, serviceManager } from "./services";
import { attempt, carryOut, makeMachine, said } from "./testing";

const service = (role: Role, settings: Settings, id = `factorify-${role}.service`): KnownService => ({ id, pid: 1, code: { role, folder: "/opt/factorify", settings } });

/** A machine, and a shell on it with these settings. */
const setup = (env: Settings = {}, shell = "http://127.0.0.1:4310") => {
  const printed: Array<string> = [];
  const print = (line: string) => void printed.push(line);
  const { machine } = makeMachine({ checkout: "/opt/factorify" });
  const context = { machine, env, print, plane: makeControlPlane({ baseUrl: shell, workerToken: "", operatorToken: "" }) };
  return { machine, printed, context, find: (...services: ReadonlyArray<KnownService>) => carryOut(runningOf(services, context)) };
};

const workersOf = (all: ReadonlyArray<Running>) => all.flatMap((one) => (one.role === "worker" ? [one] : []));
const workerOf = (all: ReadonlyArray<Running>) => must(workersOf(all)[0], "a worker");

describe("what speaks for a service", () => {
  it("is the control plane where its settings say, and the worker that they name there", async () => {
    const found = await setup().find(
      service("control-plane", { FACTORIFY_BIND_HOST: "0.0.0.0", FACTORIFY_PORT: "4999" }),
      service("control-plane", { FACTORIFY_BIND_HOST: "::1" }),
      service("worker", { FACTORIFY_WORKER_NAME: "Film worker", FACTORIFY_CONTROL_PLANE_URL: "http://elsewhere:4310/" }),
      service("worker", { FACTORIFY_HOST_SLUG: "Big-Box.lan", FACTORIFY_URL: "http://one:1", FACTORIFY_CONTROL_PLANE_URL: "http://two:2" }),
      service("worker", { FACTORIFY_WORKER_ID: "mine" }),
      { id: "factorify-script.service", pid: 7, code: undefined },
    );
    expect(found).toMatchObject([
      { role: "control-plane", plane: { baseUrl: "http://127.0.0.1:4999" } },
      { role: "control-plane", plane: { baseUrl: "http://[::1]:4310" } },
      { plane: { baseUrl: "http://elsewhere:4310" }, workerId: "worker-studio-film-worker" },
      { plane: { baseUrl: "http://one:1" }, workerId: "worker-big-box" },
      { plane: { baseUrl: "http://127.0.0.1:4310" }, workerId: "mine" },
    ]);
  });

  it("is asked with the service's own token, and as the operator only where that token is for the same control plane", async () => {
    const [workerToken, operatorToken] = ["worker-token-of-this-test", "operator-token-of-this-test"];
    const { base, srv } = await open({ workerBearerToken: workerToken, operatorToken });
    const worker = service("worker", { FACTORIFY_URL: base.replace("127.0.0.1", "localhost"), FACTORIFY_WORKER_TOKEN: workerToken });
    /** What it hears when it asks about a run that there is not. */
    const hears = async (all: ReadonlyArray<Running>) => {
      const answer = await attempt(workerOf(all).plane.ask(cp.runs.diagnoseRun, { runId: "run_none" }));
      return "code" in answer ? answer.code : undefined;
    };
    expect(await hears(await setup().find(worker))).toBe("unauthorized");
    const plane = service("control-plane", { FACTORIFY_PORT: String(srv.port), FACTORIFY_OPERATOR_TOKEN: operatorToken });
    expect(await hears(await setup().find(worker, plane))).toBe("not_found");
    expect(await hears(await setup({ FACTORIFY_OPERATOR_TOKEN: operatorToken }, base).find(worker))).toBe("not_found");
    expect(await hears(await setup({ FACTORIFY_OPERATOR_TOKEN: operatorToken }, "http://127.0.0.1:1").find(worker))).toBe("unauthorized");
  });

  it("finds a worker's token in the file that its settings name", async () => {
    const { machine, find } = setup();
    writeFiles(machine.home, {
      ".config/factorify/config.toml": '[control_plane]\nsecrets_env_path = "~/runtime.env"\n',
      "runtime.env": "FACTORIFY_WORKER_TOKEN=worker-token-of-this-test\n",
    });
    const { base, cli } = await open({ workerBearerToken: "worker-token-of-this-test" });
    const worker = workerOf(await find(service("worker", { FACTORIFY_URL: base, FACTORIFY_WORKER_ID: "w1" })));
    // It may ask, and hears that there is no such worker.
    expect(await attempt(drain(worker))).toMatchObject({ code: "not_found" });
    expect((await cli("workers", "list")).stdout).toBe('{"workers":[]}\n');
  });
});

describe("letting workers finish", () => {
  // @spec INV-DISPATCH-058
  it("waits for the runs that any of them holds, says what each is at, and gives them no other", async () => {
    const plane = await open();
    const { printed, context, find } = setup();
    const both = workersOf(await find(...["w1", "w2"].map((id) => service("worker", { FACTORIFY_URL: plane.base, FACTORIFY_WORKER_ID: id }))));
    await plane.push("run_rivers", "Rivers of Europe");
    const worker = await plane.worker();
    const run = await worker.take();
    await run.start("write");
    await plane.push("run_next");
    // This one has nothing to do from the start.
    await plane.worker("w2");

    for (const one of both) await carryOut(drain(one));
    let isIdle = false;
    const idle = carryOut(untilIdle(both, context)).then(() => (isIdle = true));
    await vi.waitFor(() => expect(printed.map(inAMoment)).toEqual(['  "Rivers of Europe" (run_rivers): "write" has run for a moment on w1 (studio).']));
    await run.finish("write", { outcome: { ok: true, value: "x" } });
    await run.start("render");
    await vi.waitFor(() => expect(printed.slice(1)).toEqual([expect.stringMatching(/^ {2}"Rivers of Europe" \(run_rivers\): "render" has run for .+ on w1 \(studio\)\.$/)]));
    expect(isIdle).toBe(false);
    await expect(worker.take()).rejects.toThrow("a run to claim");
    await run.end();
    await idle;
    expect(printed).toHaveLength(2);

    await carryOut(resume(workerOf(both)));
    expect((await worker.take()).runId).toBe("run_next");
  });

  // @spec INV-DISPATCH-058
  it("does the same with the worker beside one, for the agents that look after its factories: both end with the service", async () => {
    const plane = await open();
    const { printed, context, find } = setup();
    const one = workerOf(await find(service("worker", { FACTORIFY_URL: plane.base, FACTORIFY_WORKER_ID: "w1" })));
    await plane.worker("w1");
    const beside = await plane.worker("w1-supervisor");
    await plane.push("run_look", "Look after films");
    const run = await beside.take();
    await run.start("look-1");
    await plane.push("run_next");

    await carryOut(drain(one));
    await expect(beside.take()).rejects.toThrow("a run to claim");
    const idle = carryOut(untilIdle([one], context));
    await vi.waitFor(() => expect(printed.map(inAMoment)).toEqual(['  "Look after films" (run_look): "look-1" has run for a moment on w1-supervisor (studio).']));
    await run.end();
    await idle;

    await carryOut(resume(one));
    expect((await beside.take()).runId).toBe("run_next");
  });
});

describe("restarting a service", () => {
  interface Behaviour {
    /** Whether the service gets another process. */
    readonly starts?: boolean;
    /** Whether each process ends soon, and gets a successor. */
    readonly crashes?: boolean;
    readonly patience?: Machine["patience"];
  }

  /** systemd, where restarting does what the test says. */
  const systemd = (onRestart: () => void, { starts = true, crashes = false, patience = "10 seconds" }: Behaviour = {}) => {
    let pid = 1;
    let looks = 0;
    const { machine } = makeMachine(
      { checkout: "/opt/factorify", patience },
      {
        systemctl: ([, verb, ...rest]) => {
          if (verb === "show" && pid > 1 && crashes && ++looks % 3 === 0) pid += 1;
          if (verb === "show") return said(["control-plane", "worker"].map((role) => `Id=factorify-${role}.service\nMainPID=${pid}`).join("\n\n"));
          expect([verb, ...rest]).toEqual(["restart", rest[0]]);
          setTimeout(() => {
            if (starts) pid += 1;
            onRestart();
          }, 50);
          return said();
        },
        journalctl: () => said("Error: no such table: runs\nNode.js v24"),
      },
    );
    const manager = must(serviceManager(machine), "a service manager");
    return (one: KnownService, running: Running | undefined, version: string) => attempt(bringUp(machine, manager, { service: one, running, version }, manager.restart(one.id)));
  };

  it("waits until the control plane answers with the new version", async () => {
    const before = await open({ version: "1.4.0+aaaaaaa" });
    const { port } = before.srv;
    const plane = service("control-plane", { FACTORIFY_PORT: String(port) });
    const [running] = await setup().find(plane);
    const again = systemd(() => void before.close().then(() => open({ version: "1.4.0+bbbbbbb", port, dir: before.dir })));
    expect(await again(plane, running, "1.4.0+bbbbbbb")).toBeUndefined();
  });

  it("waits until a worker is heard from again, with the new version or one that says none", async () => {
    const { base, worker } = await open();
    await worker("w1", "studio", "1.4.0+aaaaaaa");
    const known = service("worker", { FACTORIFY_URL: base, FACTORIFY_WORKER_ID: "w1" });
    const [running] = await setup().find(known);
    const again = (version: string) => systemd(() => void setTimeout(() => void worker("w1", "studio", version), 200));
    expect(await again("1.4.0+bbbbbbb")(known, running, "1.4.0+bbbbbbb")).toBeUndefined();
    expect(await again("1.0.0")(known, running, "1.4.0+aaaaaaa")).toBeUndefined();
  });

  it("says what is missing and shows the end of the log when it does not come back", async () => {
    const { base, srv, worker } = await open({ version: "1.4.0+aaaaaaa" });
    await worker("w1", "studio", "1.4.0+aaaaaaa");
    const [plane, known] = [service("control-plane", { FACTORIFY_PORT: String(srv.port) }), service("worker", { FACTORIFY_URL: base, FACTORIFY_WORKER_ID: "w1" })];
    const running = await setup().find(plane, known);
    const why = (one: KnownService, starts = true) => systemd(() => undefined, { starts, patience: "400 millis" })(one, running.find(({ id }) => id === one.id), "1.4.0+bbbbbbb");
    const log = "\nThe end of its log:\n  Error: no such table: runs\n  Node.js v24";
    expect(await why(plane)).toMatchObject({ message: `factorify-control-plane.service was started and is not there with 1.4.0+bbbbbbb. It runs 1.4.0+aaaaaaa.${log}` });
    expect(await why(known)).toMatchObject({ message: `factorify-worker.service was started and is not there with 1.4.0+bbbbbbb. ${base} has not heard from it.${log}` });
    expect(await why(plane, false)).toMatchObject({ message: `factorify-control-plane.service was started and is not there with 1.4.0+bbbbbbb. It has no new process.${log}` });
  });

  it("does not wait on for a service that ends by itself again and again", async () => {
    const { base } = await open();
    const known = service("worker", { FACTORIFY_URL: base, FACTORIFY_WORKER_ID: "w1" });
    const [running] = await setup().find(known);
    expect(await systemd(() => undefined, { crashes: true, patience: "1 hour" })(known, running, "1.4.0+bbbbbbb")).toMatchObject({
      message: "factorify-worker.service was started and is not there with 1.4.0+bbbbbbb. It ends by itself again and again.\nThe end of its log:\n  Error: no such table: runs\n  Node.js v24",
    });
  });
});
