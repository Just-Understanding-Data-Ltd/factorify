import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "@tx-agent-kit/testing/testing";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import type { ControlPlaneClient, ProviderCredential } from "./client";
import { makeModelReporter } from "./instance-models";
import { fakeProgram } from "./test-support";

/** A machine with a `codex` that lists one model, and notes each time it is asked. */
const machine = (hangs = false) => {
  const dir = tempDir();
  const calls = join(dir, "calls");
  const answers = [{ id: 1, result: {} }, { id: 2, result: { data: [{ id: "gpt-a", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] } }];
  const binaryPath = fakeProgram(dir, "codex-2", [
    `echo "$1 $CODEX_HOME" >> '${calls}'`,
    // The request, and for the list also the notice before it.
    ...(hangs ? ["exec sleep 60"] : ["read asked", `echo '${JSON.stringify(answers[0])}'`, "read ready", "read asked", `echo '${JSON.stringify(answers[1])}'`]),
  ]);
  const reports: Array<Parameters<ControlPlaneClient["updateOAuthFlow"]>[0]> = [];
  const stop = new AbortController();
  const report = makeModelReporter(
    {
      resolveProviderCredential: (providerId): Effect.Effect<ProviderCredential> =>
        Effect.succeed({ providerId, authMode: "oauth", homePath: `/srv/${providerId}`, ...(providerId.startsWith("codex") ? { binaryPath } : {}) }),
      updateOAuthFlow: (payload) => Effect.sync(() => void reports.push(payload)),
    },
    "w1",
    { env: { PATH: dir }, home: join(dir, "home"), isolatedHome: join(dir, "isolated") },
    stop.signal,
  );
  return { report, reports, stop, calls: () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []) };
};
const instance = (providerId: string, protocol: string, revision = "1") => ({ providerId, protocol, revision });

describe("the models a worker reports", () => {
  it("are those of each instance whose program it has", async () => {
    const { report, reports, calls } = machine();
    await Effect.runPromise(
      report([instance("codex-b", "codex-app-server"), instance("kiro", "kiro-acp"), instance("later", "of-a-newer-version"), instance("router", "openai-compat")]),
    );
    expect(reports).toMatchObject([{ workerId: "w1", providerModels: [{ providerId: "codex-b", models: [{ id: "gpt-a", options: [{ id: "reasoning_effort", role: "reasoning" }] }] }] }]);
    expect(calls()).toEqual(["app-server /srv/codex-b"]);
  });

  it("are no longer waited for once the worker stops, and never asked for after", async () => {
    const { report, reports, stop, calls } = machine(true);
    const asking = Effect.runPromise(report([instance("codex", "codex-app-server")]));
    await vi.waitFor(() => expect(calls()).toHaveLength(1), { timeout: 10_000 });
    stop.abort();
    await asking;
    await Effect.runPromise(report([instance("codex-b", "codex-app-server")]));
    expect(calls()).toHaveLength(1);
    expect(reports).toEqual([]);
  }, 20_000);

  it("are asked for again after an hour or a change of settings, and not at every poll", async () => {
    const { report, reports } = machine();
    const poll = (revision: string) => report([instance("codex", "codex-app-server", revision)]);
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* poll("1");
        yield* poll("1");
        expect(reports).toHaveLength(1);
        yield* poll("2");
        expect(reports).toHaveLength(2);
        yield* TestClock.adjust("61 minutes");
        yield* poll("2");
        expect(reports).toHaveLength(3);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });
});
