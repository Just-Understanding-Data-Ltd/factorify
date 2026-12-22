/** Each command that a diagnosis tells a person to type does what it says, typed like that. */
import { expect, it } from "vitest";
import { must } from "@factorify/testing/testing";
import { cliTests } from "./testing";

const { open } = cliTests();

/** The commands in the "To do" of a run's diagnosis, or of the system's. */
const advice = (text: string): ReadonlyArray<string> => [...text.matchAll(/factorify ((?:"[^"]*"|[^,"\n(])+?)(?=,|\.? ?$|\. |\)| \(| for example| or )/gm)].map(([, command = ""]) => command);

const typed = (command: string): ReadonlyArray<string> => [...command.matchAll(/"([^"]*)"|(\S+)/g)].map(([, quoted, bare]) => quoted ?? bare ?? "");

it("puts queues and workers right as it is told", async () => {
  const cp = await open();
  await cp.push("run_a");
  await cp.push("run_b");
  await cp.worker();
  await cp.post("/v1/queues/default/pause", {});
  await cp.post("/v1/workers/w1/drain", {});
  const said = (await cp.cli("diagnose")).stdout;
  expect(advice(said)).toContain("cp queues.resume --queueId default");
  expect(await cp.cli("cp", "queues.resume", "--queueId", "default")).toMatchObject({ exitCode: 0 });
  expect((await cp.cli("diagnose")).stdout).not.toContain("paused");
  expect(await cp.cli("cp", "queues.create", "--id", "default", "--maxConcurrency", "4")).toMatchObject({ exitCode: 0 });
  expect(await cp.cli("cp", "queues.create", "--id", "default", "--spendCapMillicents", "1100000")).toMatchObject({ exitCode: 0 });
  expect(must((await cp.cli("status")).stdout.match(/default .*/), "the queue")[0]).toContain("0 of 4 running");
  expect(await cp.cli("cp", "workers.deregister", "--workerId", "w1")).toMatchObject({ exitCode: 0 });
  expect((await cp.cli("status")).stdout).not.toContain("w1");
});

it("moves runs along as it is told", async () => {
  const cp = await open();
  await cp.push("run_failed");
  const worker = await cp.worker();
  const attempt = await worker.take();
  await attempt.step("write");
  await attempt.end({ ok: false, error: { signature: "provider_auth", message: "Log in again" } });
  const failed = (await cp.cli("diagnose", "run_failed")).stdout;
  const [resume = ""] = advice(failed);
  expect(resume).toBe("cp runs.resume --runId run_failed");
  expect(await cp.cli(...typed(resume))).toMatchObject({ exitCode: 0 });
  expect((await cp.cli("diagnose", "run_failed")).stdout).toContain("It is queued");
  expect(await cp.cli("cp", "runs.list", "--status", "failed", "--limit", "5")).toMatchObject({ exitCode: 0 });

  const second = await worker.take();
  await second.askFor("approve");
  const review = (await cp.cli("diagnose", "run_failed")).stdout;
  const back = must(advice(review).find((command) => command.startsWith("send-back")), "a way back");
  const sentBack = await cp.cli(...typed(back));
  expect(sentBack.exitCode).toBe(0);
  expect(sentBack.stdout).toContain('back to "write"');
});
