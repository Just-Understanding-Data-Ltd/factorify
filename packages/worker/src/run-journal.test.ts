import { Effect } from "effect";
import { failureOf, interceptFetch } from "@factorify/testing/testing";
import { describe, expect, it } from "vitest";
import { makeControlPlaneClient } from "./client";
import { makeRunJournal } from "./run-journal";
import { type FakeAnswer, fakeControlPlane } from "./testing";

/** Asks to start a step while the control plane gives these answers in turn, the last one over and over. */
const starting = async (...answers: ReadonlyArray<FakeAnswer>) => {
  let asked = 0;
  const cp = await fakeControlPlane(() => answers[Math.min(asked++, answers.length - 1)]);
  const client = makeControlPlaneClient({ baseUrl: cp.url, bearerToken: "secret", workerId: "w 1" });
  const journal = makeRunJournal(client, { runId: "run_a", attempt: 3 }, 1);
  const result = await Effect.runPromise(journal.startStep({ name: "draft", kind: "step" }).pipe(Effect.result));
  return { cp, result: result._tag === "Success" ? result.success : result.failure.reason };
};

const run = { next: "run", runSpentMillicents: 7 } as const;

describe("the run's journal over HTTP", () => {
  it("binds every call to the attempt's lease", async () => {
    const { cp, result } = await starting({ body: run });
    expect(result).toEqual(run);
    expect(cp.calls).toEqual([
      { path: "/v1/workers/w%201/start-step", auth: "Bearer secret", body: { runId: "run_a", attempt: 3, name: "draft", kind: "step" } },
    ]);
  });

  it("repeats a call through a short outage", async () => {
    const { cp, result } = await starting({ status: 503 }, { status: 429 }, { status: 500 }, { body: run });
    expect(result).toEqual(run);
    expect(cp.calls).toHaveLength(4);
  });

  it("gives up when the outage lasts", async () => {
    const { cp, result } = await starting({ status: 503 });
    expect(result).toBe("unavailable");
    expect(cp.calls).toHaveLength(7);
  });

  // The step was finished and paid for, and was done again because of a proxy that answered in between.
  // @spec INV-DISPATCH-012
  it("repeats a call that something between the two answered, with a page or with JSON of its own", async () => {
    const page = () => new Response("<html>One moment</html>", { headers: { "content-type": "text/html" } });
    const others = [page, page, page, () => Response.json({ status: "ok" }), page, () => Response.json({ status: "ok" })];
    interceptFetch((url) => (url.endsWith("/start-step") ? others.shift()?.() : undefined));
    const { cp, result } = await starting({ body: run });
    expect(result).toEqual(run);
    expect({ left: others.length, calls: cp.calls.length }).toEqual({ left: 0, calls: 1 });
  });

  // @spec INV-DISPATCH-076
  it("asks three times when the answer makes no sense, which a newer worker may be able to read", async () => {
    const { cp, result } = await starting({ body: { next: "dance" } });
    expect(result).toBe("unavailable");
    expect(cp.calls).toHaveLength(3);
  });

  it.each([
    ["the lease has moved on", { status: 409 }, "lease_lost"],
    ["the control plane refuses", { status: 400, body: { error: "no such step" } }, "refused"],
    ["the token is wrong", { status: 401 }, "refused"],
  ] as const)("asks once when %s", async (_, answer, reason) => {
    const { cp, result } = await starting(answer);
    expect(result).toBe(reason);
    expect(cp.calls).toHaveLength(1);
  });

  it("sends nothing the control plane could never take, and says that it was refused", async () => {
    const cp = await fakeControlPlane();
    const journal = makeRunJournal(makeControlPlaneClient({ baseUrl: cp.url, bearerToken: "", workerId: "w1" }), { runId: "run_a", attempt: 1 }, 1);
    expect(await failureOf(journal.stopStep({ name: "draft", costMillicents: Number.NaN }))).toMatchObject({ reason: "refused" });
    expect(cp.calls).toEqual([]);
  });

  it("tries once to say what a stopped step had cost, because the attempt's end waits for it", async () => {
    const cp = await fakeControlPlane(() => ({ status: 503 }));
    const journal = makeRunJournal(makeControlPlaneClient({ baseUrl: cp.url, bearerToken: "", workerId: "w1" }), { runId: "run_a", attempt: 1 }, 1);
    const stopped = { name: "draft", costMillicents: 9, providerId: "p" };
    expect(await failureOf(journal.stopStep(stopped))).toMatchObject({ reason: "unavailable" });
    expect(cp.calls).toMatchObject([{ path: "/v1/workers/w1/stop-step", body: { runId: "run_a", attempt: 1, ...stopped } }]);
  });

  it("sends the other operations as the protocol has them", async () => {
    const outcome = { ok: true, value: "hello" } as const;
    const cp = await fakeControlPlane((operation) => ({
      body:
        operation === "finish-step"
          ? { next: "continue", outcome }
          : operation === "ask-wait"
            ? { state: "waiting" }
            : { status: "queued" },
    }));
    const journal = makeRunJournal(makeControlPlaneClient({ baseUrl: cp.url, bearerToken: "", workerId: "w1" }), { runId: "run_a", attempt: 1 }, 1);
    await Effect.runPromise(journal.finishStep({ name: "draft", kind: "step", outcome, durationMs: 5 }));
    await Effect.runPromise(journal.askWait({ kind: "timer", name: "nap", durationMs: 1000 }));
    await Effect.runPromise(journal.askWait({ kind: "signal", name: "go" }, "draft"));
    await Effect.runPromise(journal.leave({ reason: "waiting", names: ["nap"] }));
    await Effect.runPromise(journal.finish({ outcome }));
    const lease = { runId: "run_a", attempt: 1 };
    expect(cp.calls.map(({ path, body }) => [path.split("/").at(-1), body])).toEqual([
      ["finish-step", { ...lease, name: "draft", kind: "step", outcome, durationMs: 5 }],
      ["ask-wait", { ...lease, wait: { kind: "timer", name: "nap", durationMs: 1000 } }],
      ["ask-wait", { ...lease, wait: { kind: "signal", name: "go" }, insteadOf: "draft" }],
      ["leave-run", { ...lease, because: { reason: "waiting", names: ["nap"] } }],
      ["finish-run", { ...lease, outcome }],
    ]);
  });
});
