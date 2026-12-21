import { mergeSecretTemplate } from "./setup-lib";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncExecution, validateNative } from "./setup-lib";
import { describe, it, expect } from "vitest";
import { resolveSetup, setupChecklist } from "./setup-lib";
const config = { version: 1 as const, temporal: null, environments: {} };
describe("guided setup", () => {
  it("returns machine readable questions without silently deciding", () => {
    expect(
      resolveSetup({ provider: "postgres", decision: null }, config, {})
        .missing,
    ).toEqual(["database", "temporal"]);
  });
  it("accepts explicit agent choices and resumes saved decisions", () => {
    const result = resolveSetup(
      { provider: "postgres", decision: "postgres" },
      config,
      { temporal: false },
    );
    expect(result).toMatchObject({
      database: "postgres",
      temporal: false,
      missing: [],
    });
    expect(
      resolveSetup(
        { provider: "d1", decision: "d1" },
        { ...config, temporal: true },
        {},
      ).temporal,
    ).toBe(true);
  });
  it("guides humans and agents through external dependencies", () => {
    expect(setupChecklist("postgres", true).join(" ")).toContain(
      "direct/session",
    );
    expect(setupChecklist("d1", true).join(" ")).toContain("HTTPS");
    expect(setupChecklist("postgres", false).join(" ")).not.toContain(
      "Temporal namespace",
    );
  });
});

it("switches native transport across environments without rewriting user code or unrelated bindings", async () => {
  const root = await mkdtemp(join(tmpdir(), "edge-setup-"));
  try {
    await writeFile(join(root, "AGENTS.md"), "# Project\n");
    for (const app of ["api", "worker"]) {
      await mkdir(join(root, `apps/${app}`), { recursive: true });
      const resource = {
        name: `demo-${app}`,
        vars: { CUSTOM: "keep" },
        queues: {
          producers: [{ binding: "JOBS", queue: "demo-jobs" }],
          consumers:
            app === "worker"
              ? [{ queue: "demo-jobs", dead_letter_queue: "demo-dlq" }]
              : undefined,
        },
      };
      await writeFile(
        join(root, `apps/${app}/wrangler.jsonc`),
        JSON.stringify({
          ...resource,
          env: {
            staging: { ...resource, name: `demo-${app}-staging` },
            prod: { ...resource, name: `demo-${app}-prod` },
          },
        }),
      );
    }
    const execution = { version: 1 as const, temporal: true, environments: {} };
    await syncExecution(root, execution, "d1");
    let worker = JSON.parse(
      await readFile(join(root, "apps/worker/wrangler.jsonc"), "utf8"),
    );
    expect(
      worker.queues.producers.find(
        (q: { binding: string }) => q.binding === "NATIVE_DISPATCH",
      ).queue,
    ).toBe("demo-native-dispatch");
    expect(
      worker.env.prod.queues.consumers.find((q: { queue: string }) =>
        q.queue.endsWith("-native-dispatch"),
      ).queue,
    ).toBe("demo-prod-native-dispatch");
    await syncExecution(root, execution, "postgres");
    worker = JSON.parse(
      await readFile(join(root, "apps/worker/wrangler.jsonc"), "utf8"),
    );
    expect(worker.queues.producers).toHaveLength(1);
    expect(worker.vars.NATIVE_TRANSPORT).toBe("postgres");
    expect(worker.vars.CUSTOM).toBe("keep");
    await syncExecution(root, { ...execution, temporal: false }, "d1");
    expect(await readFile(join(root, "AGENTS.md"), "utf8")).toContain(
      "Temporal decision: disabled",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("rejects secret-bearing endpoints and requires TLS for Temporal credentials", () => {
  const base = {
    address: "temporal.example.test:7233",
    namespace: "test",
    queuePrefix: "demo-local",
    auth: "api-key" as const,
    tls: false,
    dispatcherUrl: "https://user:secret@example.test",
    apiUrl: "https://app.example.test",
    recoverySeconds: 60,
  };
  expect(validateNative(base, "prod")).toContain(
    "Temporal credentials require TLS",
  );
  expect(validateNative(base, "prod")).toContain(
    "dispatcherUrl must be HTTPS (loopback HTTP is allowed locally)",
  );
});

it("resumes numeric Postgres secret fields and preserves customised 1Password references", () => {
  const existing = "POSTGRES_SHARD_0_URL=op://custom/dev/SHARD_0\n";
  expect(
    mergeSecretTemplate(existing, [
      "POSTGRES_SHARD_0_URL=op://default/dev/SHARD_0",
      "NATIVE_BRIDGE_SECRET=op://default/dev/BRIDGE",
    ]),
  ).toBe(existing + "NATIVE_BRIDGE_SECRET=op://default/dev/BRIDGE\n");
  expect(() =>
    mergeSecretTemplate("NATIVE_BRIDGE_SECRET=plaintext\n", []),
  ).toThrow("only op://");
});
