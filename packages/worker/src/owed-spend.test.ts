/** What a killed worker owed, from the files it left to the control plane. */
import { existsSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { tempDir } from "@factorify/testing/testing";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkerClientError } from "./client";
import { makeOwedSpendStore } from "./owed-spend";
import { makeSpendLedger } from "./spend-ledger";

const store = makeOwedSpendStore("http://cp.test", `owed-test-${process.pid}`);
const attempt = { runId: "run/1", attempt: 2 };
const voice = { step: "voice", costMillicents: 40, providerId: "voice" };
const film = { step: "film", costMillicents: 3000 };
afterEach(() => {
  store.keep({ ...attempt, owed: [] });
});

/** Tell what is kept to a control plane that answers each step with this status, and give the steps it was told of. */
const tell = (statuses: Readonly<Record<string, number>>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const told: Array<string> = [];
      const stopStep = ({ name }: { readonly name: string }) =>
        Effect.suspend(() => {
          told.push(name);
          const status = statuses[name];
          return status === undefined ? Effect.succeed({ recorded: true }) : new WorkerClientError({ endpoint: "stop-step", status, message: "No" });
        });
      const telling = yield* Effect.forkChild(store.tell(store.kept(), { stopStep }));
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(telling);
      return [...new Set(told)];
    }).pipe(Effect.provide(TestClock.layer())),
  );

// @spec INV-DISPATCH-016, INV-WF-040
describe("spend that is owed", () => {
  it("is kept as the ledger has it, and gone once nothing is owed", () => {
    const ledger = makeSpendLedger((owed) => store.keep({ ...attempt, owed }));
    ledger.add("voice", { costMillicents: 30, providerId: "voice" });
    ledger.add("voice", { costMillicents: 10 });
    expect(store.kept()).toEqual([{ ...attempt, owed: [voice] }]);
    ledger.owe("voice", { costMillicents: 35 });
    expect(store.kept()).toEqual([{ ...attempt, owed: [{ step: "voice", costMillicents: 35 }] }]);
    ledger.settle("voice", 35);
    expect(store.kept()).toEqual([]);
  });

  // @spec INV-DUR-071
  it("goes with what the step used, which is owed by itself when nobody was billed for it", async () => {
    const answer = { providerId: "claude", authMode: "oauth", ok: true, listPriceMillicents: 70, durationMs: 9 } as const;
    const ledger = makeSpendLedger((owed) => store.keep({ ...attempt, owed }));
    ledger.used("draft", answer);
    ledger.add("voice", { costMillicents: 40, providerId: "voice" });
    ledger.used("voice", answer);
    ledger.used("draft", { ...answer, ok: false });
    ledger.owe("voice", { costMillicents: 40, providerId: "voice" });
    ledger.owe("draft", { costMillicents: 0 });
    expect(store.kept()).toEqual([{ ...attempt, owed: [{ step: "draft", costMillicents: 0, usage: [answer, { ...answer, ok: false }] }, { ...voice, usage: [answer] }] }]);
    expect(ledger.total()).toBe(40);
    const told: Array<object> = [];
    await Effect.runPromise(store.tell(store.kept(), { stopStep: (step) => Effect.sync(() => (told.push(step), { recorded: true })) }));
    expect(told).toEqual([
      { ...attempt, name: "draft", costMillicents: 0, usage: [answer, { ...answer, ok: false }] },
      { ...attempt, name: "voice", costMillicents: 40, providerId: "voice", usage: [answer] },
    ]);
    expect(store.kept()).toEqual([]);
  });

  // Its answer came as it was stopped, so the step had not heard yet what that cost.
  it("is still owed when the step itself says that it cost nothing", () => {
    const answer = { providerId: "voice", authMode: "api_key", ok: true, listPriceMillicents: 40, durationMs: 9 } as const;
    const ledger = makeSpendLedger((owed) => store.keep({ ...attempt, owed }));
    ledger.add("voice", { costMillicents: 40, providerId: "voice" });
    ledger.used("voice", answer);
    ledger.owe("voice", { costMillicents: 0 });
    expect(store.kept()).toEqual([{ ...attempt, owed: [{ ...voice, usage: [answer] }] }]);
    ledger.settle("voice", 0);
    expect(store.kept()).toEqual([{ ...attempt, owed: [voice] }]);
    expect(ledger.total()).toBe(40);
  });

  // The next try asks about the same job, and takes back the same.
  // @spec INV-WF-141
  it("is not made less by what a job cost less than was noted, when that could not be noted", () => {
    const ledger = makeSpendLedger((owed) => store.keep({ ...attempt, owed }));
    ledger.settle("film##job-1", 4000);
    ledger.owe("film##job-1-paid", { costMillicents: -500, providerId: "p" });
    expect(store.kept()).toEqual([]);
    expect(ledger.total()).toBe(4000);
  });

  // The system empties its folder for temporary files, on a restart among others.
  it("is kept in the user's own folder for state, and still found where earlier workers left it", () => {
    const state = tempDir();
    vi.stubEnv("XDG_STATE_HOME", state);
    const own = makeOwedSpendStore("http://cp.test", "w1");
    own.keep({ ...attempt, owed: [voice] });
    const [file = ""] = readdirSync(join(state, "factorify", "owed-spend"), { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".json"));
    const left = join(tmpdir(), "factorify-owed-spend", file);
    mkdirSync(dirname(left), { recursive: true });
    renameSync(join(state, "factorify", "owed-spend", file), left);
    expect(own.kept()).toEqual([{ ...attempt, owed: [voice] }]);
    own.keep({ ...attempt, owed: [] });
    expect(own.kept()).toEqual([]);
    expect(existsSync(left)).toBe(false);
  });

  it("is not another control plane's or worker's to tell", () => {
    store.keep({ ...attempt, owed: [voice] });
    expect(makeOwedSpendStore("http://other.test", `owed-test-${process.pid}`).kept()).toEqual([]);
    expect(makeOwedSpendStore("http://cp.test", "another").kept()).toEqual([]);
  });

  it("is forgotten once it was heard, also when the lease has moved on, and kept when nobody answered", async () => {
    store.keep({ ...attempt, owed: [voice, film] });
    expect(await tell({ voice: 409, film: 503 })).toEqual(["voice", "film"]);
    expect(store.kept()).toEqual([{ ...attempt, owed: [film] }]);
    expect(await tell({})).toEqual(["film"]);
    expect(store.kept()).toEqual([]);
  });
});

// @spec INV-DUR-072
it("goes by whom the control plane names as each step starts, and by whom this attempt has paid itself for as long as it goes on", () => {
  const ledger = makeSpendLedger();
  const unpriced = () => [...(ledger.limits({ perRunMaxMillicents: 100, allowedBilledProviders: [], runSpentMillicents: 0 })?.unpriced ?? [])];
  ledger.known(0, undefined, ["codex"]);
  ledger.namedNoPrice("openai-compat");
  expect(unpriced()).toEqual(["openai-compat", "codex"]);
  // The next day, or from an older control plane.
  ledger.known(0);
  expect(unpriced()).toEqual(["openai-compat"]);
});

describe("the ledger's total", () => {
  it("does not go down when the control plane's own total is an older one", () => {
    const ledger = makeSpendLedger();
    ledger.add("a", { costMillicents: 100 });
    ledger.settle("a", 100);
    ledger.known(0);
    expect(ledger.total()).toBe(100);
    ledger.known(250);
    expect(ledger.total()).toBe(250);
  });

  // @spec INV-DISPATCH-070
  it("counts a cost once while the answer to its report is on its way", () => {
    const ledger = makeSpendLedger();
    ledger.known(50);
    ledger.add("a", { costMillicents: 100 });
    // The control plane has it, and says so when "b" starts.
    ledger.known(150);
    expect(ledger.total()).toBe(150);
    ledger.settle("a", 100);
    expect(ledger.total()).toBe(150);
  });

  it("goes down again when a job costs less than was noted for it, also when a step started in between", () => {
    const ledger = makeSpendLedger();
    ledger.known(0);
    ledger.settle("clip#job", 4000);
    ledger.known(4000);
    ledger.settle("clip#job-paid", -3000);
    expect(ledger.total()).toBe(1000);
    ledger.known(1000);
    expect(ledger.total()).toBe(1000);
  });
});
