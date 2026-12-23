import { join } from "node:path";
import { tempDir } from "@factorify/testing/testing";
import { Effect, type Schema } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import type { ControlPlaneClient, ProviderCredential } from "./client";
import { makeModelReporter } from "./instance-models";
import { fakeProgram, linesOf } from "./testing";

const WEEK_S = 7 * 24 * 60 * 60;

/** A machine with a `codex` that has one model and one weekly limit, and notes what it is asked. */
const machine = ({ hangs = false, knowsLimits = true, authMode = "oauth" }: { hangs?: boolean; knowsLimits?: boolean; authMode?: "oauth" | "api_key" } = {}) => {
  const dir = tempDir();
  const calls = join(dir, "calls");
  const note = (what: string) => `echo "${what} $CODEX_HOME" >> '${calls}'`;
  const answer = (method: string, id: number, said: Schema.JsonObject) => `*'"${method}"'*) ${note(method)}; echo '${JSON.stringify({ id, ...said })}' ;;`;
  // A key is handed over first.
  const question = authMode === "api_key" ? 3 : 2;
  const models = { data: [{ id: "gpt-a", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] };
  const limits = { rateLimits: { limitId: "codex", primary: { usedPercent: 40, windowDurationMins: 10_080, resetsAt: WEEK_S } } };
  const refusal = { code: -32600, message: "unknown variant account/rateLimits/read" };
  const answers = [
    answer("initialize", 1, { result: {} }),
    answer("account/login/start", 2, { result: {} }),
    answer("model/list", question, { result: models }),
    answer("account/rateLimits/read", question, knowsLimits ? { result: limits } : { error: refusal }),
  ];
  const binaryPath = fakeProgram(dir, "codex-2", [note("start"), "while read -r asked; do", 'case "$asked" in', ...(hangs ? ["*) ;;"] : answers), "esac", "done"]);
  const reports: Array<Parameters<ControlPlaneClient["updateOAuthFlow"]>[0]> = [];
  const resolved: Array<string> = [];
  const stop = new AbortController();
  const report = makeModelReporter(
    {
      resolveProviderCredential: (providerId): Effect.Effect<ProviderCredential> =>
        Effect.sync(() => {
          resolved.push(providerId);
          return { providerId, authMode, apiKey: "sk-test", homePath: `/srv/${providerId}`, ...(providerId.startsWith("codex") ? { binaryPath } : {}) };
        }),
      updateOAuthFlow: (payload) => Effect.sync(() => void reports.push(payload)),
    },
    "w1",
    { env: { PATH: dir }, home: join(dir, "home"), isolatedHome: join(dir, "isolated") },
    stop.signal,
  );
  return {
    report,
    reports,
    resolved,
    stop,
    calls: (what: string) => linesOf(calls).filter((line) => line.startsWith(what)),
    models: () => reports.flatMap(({ providerModels = [] }) => providerModels),
    limits: () => reports.flatMap(({ providerLimits = [] }) => providerLimits),
  };
};
const instance = (providerId: string, protocol: string, revision = "1") => ({ providerId, protocol, revision });

describe("the models a worker reports", () => {
  it("are those of each instance whose program it has", async () => {
    const { report, reports, models, calls } = machine();
    await Effect.runPromise(
      report([instance("codex-b", "codex-app-server"), instance("kiro", "kiro-acp"), instance("later", "of-a-newer-version"), instance("router", "openai-compat")]),
    );
    expect(models()).toMatchObject([{ providerId: "codex-b", models: [{ id: "gpt-a", options: [{ id: "reasoning_effort", role: "reasoning" }] }] }]);
    expect(reports.map(({ workerId }) => workerId)).toEqual(["w1", "w1"]);
    expect(calls("start")).toEqual(["start /srv/codex-b", "start /srv/codex-b"]);
  });

  it("are no longer waited for once the worker stops, and never asked for after", async () => {
    const { report, reports, stop, calls } = machine({ hangs: true });
    const asking = Effect.runPromise(report([instance("codex", "codex-app-server")]));
    await vi.waitFor(() => expect(calls("start")).toHaveLength(1), { timeout: 10_000 });
    stop.abort();
    await asking;
    await Effect.runPromise(report([instance("codex-b", "codex-app-server")]));
    expect(calls("start")).toHaveLength(1);
    expect(reports).toEqual([]);
  }, 20_000);

  it("are asked for again after an hour or a change of settings, and not at every poll", async () => {
    const { report, models } = machine();
    const poll = (revision: string) => report([instance("codex", "codex-app-server", revision)]);
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* poll("1");
        yield* poll("1");
        expect(models()).toHaveLength(1);
        yield* poll("2");
        expect(models()).toHaveLength(2);
        yield* TestClock.adjust("61 minutes");
        yield* poll("2");
        expect(models()).toHaveLength(3);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });
});

describe("what a worker reports to be left of the limits", () => {
  it("is what the agent of each instance says, every ten minutes and when its settings change", async () => {
    const { report, limits, models } = machine();
    const poll = (revision: string) => report([instance("codex", "codex-app-server", revision)]);
    const said = { providerId: "codex", limits: [{ name: "Weekly", periodMinutes: 10_080, remainingPct: 60, resetsAt: "1970-01-08T00:00:00.000Z" }] };
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* poll("1");
        yield* poll("1");
        expect(limits()).toEqual([said]);
        yield* TestClock.adjust("9 minutes");
        yield* poll("1");
        expect(limits()).toHaveLength(1);
        yield* TestClock.adjust("2 minutes");
        yield* poll("1");
        expect(limits()).toEqual([said, said]);
        yield* poll("2");
        expect(limits()).toHaveLength(3);
        // The list of models is asked for less often.
        expect(models()).toHaveLength(2);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });

  it("is nothing for a program that cannot say, whose models are still told", async () => {
    const { report, limits, models } = machine({ knowsLimits: false });
    await Effect.runPromise(report([instance("codex", "codex-app-server")]));
    expect(limits()).toEqual([]);
    expect(models()).toHaveLength(1);
  });

  it("is that there are none when a key pays, for which its program is not started", async () => {
    const { report, limits, calls } = machine({ authMode: "api_key" });
    await Effect.runPromise(report([instance("codex", "codex-app-server")]));
    expect(limits()).toEqual([{ providerId: "codex", limits: [] }]);
    expect(calls("start")).toHaveLength(1);
    expect(calls("account/rateLimits/read")).toEqual([]);
  });

  it("asks nothing of the control plane for a provider that can never tell", async () => {
    const { report, resolved } = machine();
    const poll = report([instance("pi", "pi-rpc")]);
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* poll;
        expect(resolved).toEqual(["pi"]);
        // Its models are not due yet.
        yield* TestClock.adjust("9 minutes");
        yield* poll;
        expect(resolved).toEqual(["pi"]);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });
});
