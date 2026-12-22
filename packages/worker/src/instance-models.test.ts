import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ControlPlaneClient, ProviderCredential } from "./client";
import { makeModelReporter } from "./instance-models";

const folders: Array<string> = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A machine with a `codex` that lists one model, and notes each time it is asked. */
const machine = (hangs = false) => {
  const dir = mkdtempSync(join(tmpdir(), "factorify-models-"));
  folders.push(dir);
  const binaryPath = join(dir, "codex-2");
  const calls = join(dir, "calls");
  const list = JSON.stringify({ models: [{ slug: "gpt-a", supported_reasoning_levels: [{ effort: "low" }] }] });
  writeFileSync(binaryPath, `#!/bin/sh\necho "$* $CODEX_HOME" >> '${calls}'\n${hangs ? "exec sleep 60" : `echo '${list}'`}\n`);
  chmodSync(binaryPath, 0o755);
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
    expect(calls()).toEqual(["debug models /srv/codex-b"]);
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
