/** Following runs against a real control plane, also across its restart. */
import { afterEach, expect, it, vi } from "vitest";
import { must, parseJson } from "@factorify/testing/testing";
import { runFactorifyCli } from "../factorify-cli";
import { cliTests, inAMoment } from "./testing";

const { open } = cliTests();

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/** `factorify watch` under way: what it printed, without the times of day, and how it ends. */
const watching = (base: string, ...argv: ReadonlyArray<string>) => {
  const ending = new AbortController();
  stops.push(() => ending.abort());
  const lines: Array<string> = [];
  const print = (line: string) => void lines.push(inAMoment(line.replace(/^\d\d:\d\d:\d\d /, "TIME ")));
  const done = runFactorifyCli(["watch", ...argv], { baseUrl: base, print, stop: ending.signal }).then((result) => ({ ...result, stdout: inAMoment(result.stdout) }));
  /** Until a line that contains this is printed. */
  const shows = (text: string) => vi.waitFor(() => expect(lines.join("\n")).toContain(text), { timeout: 8_000, interval: 10 });
  return { lines, done, shows, stop: () => ending.abort() };
};

it("follows a run from its beginning until it passed", async () => {
  const cp = await open();
  await cp.push("run_rivers", "Rivers of Europe");
  const worker = await cp.worker();
  const first = await worker.take();
  await first.step("write");
  const watch = watching(cp.base, "run_riv");
  await watch.shows("no step of it runs now");
  await first.judge("judge", 72);
  await first.askFor("approve");
  await watch.shows("To do: Decide it: pnpm factorify approve run_rivers");
  await cp.cli("approve", "run_rivers");
  await watch.shows("operator approved it");
  await (await worker.take()).end();
  expect(await watch.done).toEqual({ exitCode: 0, stdout: "\nIt passed a moment ago. It scored 72, and the pass mark is 85.\n", stderr: "" });
  expect(watch.lines).toEqual([
    'run_rivers  "Rivers of Europe"  (example-editorial, article@1)',
    'TIME  queued in "default"',
    "TIME  w1 takes it",
    'TIME  "write" starts',
    'TIME  "write" is done after 40 seconds',
    "\nw1 (studio) has held it for a moment, and no step of it runs now.\n",
    'TIME  "judge" starts',
    'TIME  "judge" is done after 40 seconds: it scored 72',
    'TIME  waits for a person to decide "approve"',
    expect.stringMatching(/^\nIt has waited a moment for a person to decide "approve"\. It scored 72, and the pass mark is 85\.\n {2}To do: Decide it: .+\n$/),
    "TIME  operator approved it",
    "TIME  w1 takes it",
    "TIME  passed",
  ]);
}, 20_000);

it("ends with 1 when a run fails, and says why and what to do", async () => {
  const cp = await open();
  await cp.push("run_rivers", "Rivers of Europe");
  const attempt = await (await cp.worker()).take();
  const watch = watching(cp.base, "run_rivers");
  await watch.shows("no step of it runs now");
  await attempt.start("write");
  await attempt.finish("write", { outcome: { ok: false, error: { signature: "provider_auth", message: "Log in again" } }, costMillicents: 12_000 });
  await attempt.retry("write", { signature: "provider_auth", message: "Log in again" });
  await watch.shows("tries again at ");
  await cp.cli("cancel", "run_rivers", "--note", "Later.");
  const { exitCode, stdout } = await watch.done;
  expect(exitCode).toBe(1);
  expect(stdout).toBe("\noperator cancelled it a moment ago: Later.\n");
  expect(watch.lines.slice(-4)).toEqual([
    'TIME  "write" starts',
    'TIME  "write" failed after 40 seconds, for $0.12: provider_auth',
    expect.stringMatching(/^TIME {2}tries again at \d\d:\d\d:\d\d: Log in again \(provider_auth\)$/),
    "TIME  operator cancelled it: Later.",
  ]);
  // It is over, so this only tells what happened.
  const after = watching(cp.base, "run_rivers");
  expect((await after.done).exitCode).toBe(1);
  expect(after.lines.at(-1)).toBe("TIME  operator cancelled it: Later.");
  expect(after.lines).toHaveLength(7);
}, 20_000);

it("carries on after the control plane was restarted, and leaves nothing out and tells nothing twice", async () => {
  const before = await open();
  const port = before.srv.port;
  await before.push("run_rivers", "Rivers of Europe");
  const attempt = await (await before.worker()).take();
  const watch = watching(before.base, "run_rivers");
  const all = watching(before.base);
  await watch.shows("no step of it runs now");
  await all.shows("Following");
  await attempt.start("write");
  await watch.shows('"write" starts');
  await before.close();
  await watch.shows("The control plane does not answer. Trying again until it does.");
  const after = await open({ dir: before.dir, port });
  await attempt.finish("write", { outcome: { ok: true, value: "x" } });
  await attempt.end();
  expect((await watch.done).exitCode).toBe(0);
  const events = watch.lines.filter((line) => line.startsWith("TIME"));
  expect(events).toEqual([
    'TIME  queued in "default"',
    "TIME  w1 takes it",
    'TIME  "write" starts',
    'TIME  "write" is done after 40 seconds',
    "TIME  passed",
  ]);
  expect(watch.lines).toContain("The control plane is back.");
  await all.shows("run_rivers  \"Rivers of Europe\"  passed");
  expect(all.lines.filter((line) => line.includes("starts"))).toHaveLength(1);
  await after.close();
}, 30_000);

it("follows everything when no run is named, from now on", async () => {
  const cp = await open();
  await cp.push("run_old", "Old");
  const watch = watching(cp.base);
  await watch.shows("Following");
  await cp.push("run_new", "New");
  await (await cp.worker()).take();
  await cp.post("/v1/queues/default/pause", {});
  await cp.post("/v1/workers/w1/drain", {});
  await watch.shows("The worker w1 takes nothing new.");
  watch.stop();
  expect((await watch.done).exitCode).toBe(130);
  expect(watch.lines.map((line) => line.replace(cp.base, "URL"))).toEqual([
    "Following everything at URL. Ctrl-C ends that.",
    'TIME  run_new  "New"  queued in "default"',
    "TIME  The worker w1 (studio) is online.",
    'TIME  run_old  "Old"  w1 takes it',
    'TIME  The queue "default" is paused.',
    "TIME  The worker w1 takes nothing new.",
  ]);
}, 20_000);

it("prints each event as a line of JSON for a script", async () => {
  const cp = await open();
  await cp.push("run_rivers", "Rivers of Europe");
  const attempt = await (await cp.worker()).take();
  await attempt.end();
  const watch = watching(cp.base, "run_rivers", "--json");
  expect(await watch.done).toEqual({ exitCode: 0, stdout: "", stderr: "" });
  const events = watch.lines.map((line) => parseJson(line));
  expect(events).toMatchObject([{ eventType: "run_created", runId: "run_rivers", payload: { title: "Rivers of Europe" } }, { eventType: "run_claimed", workerId: "w1" }, { eventType: "run_passed" }]);
  expect(must(watch.lines[0], "a line")).not.toContain("\n");
});

it("does not follow a control plane that is too old to say its version", async () => {
  const health = { ok: true, service: "factorify-control-plane", onlineWorkers: 0, queues: 1, sseSubscribers: 0, timestamp: "2026-12-21T07:00:00Z" };
  const fetchFn = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(health));
  stops.push(() => fetchFn.mockRestore());
  expect((await runFactorifyCli(["watch"], { baseUrl: "http://plane.example" })).stderr).toContain("The control plane at http://plane.example is older than this command.");
  expect(fetchFn).toHaveBeenCalledOnce();
});
