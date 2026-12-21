import { run, type EdgeEnv } from "@tx-agent-kit/runtime";
import type { Effect } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sendPendingEmails } from "./email-jobs";
import { memoryD1 } from "./memory-d1.test-support";

let harness: Effect.Success<ReturnType<typeof memoryD1>>;
beforeEach(async () => {
  harness = await run(memoryD1());
});
afterEach(async () => {
  vi.restoreAllMocks();
  await run(harness.dispose);
});

const pending = (env: EdgeEnv, id: string, createdAt: number) =>
  env.SHARD_0.prepare(
    "INSERT INTO email_sends (id, tenant_id, recipient, subject, body, status, created_at) VALUES (?, 'tenant-1', 'reader@example.test', 'Hello', 'Body', 'pending', ?)",
  )
    .bind(id, createdAt)
    .run();

const status = (env: EdgeEnv, id: string) =>
  env.SHARD_0.prepare("SELECT status FROM email_sends WHERE id = ?")
    .bind(id)
    .first<{ status: string }>()
    .then((row) => row?.status);

it("skips delivery without failing when Resend is not configured, and still expires stale sends", async () => {
  const { env } = harness;
  await pending(env, "fresh", Date.now());
  await pending(env, "stale", Date.now() - 24 * 3600000);
  const transport = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("External effects forbidden"));

  await expect(run(sendPendingEmails(env.SHARD_0, env))).resolves.toEqual({
    sent: 0,
    skipped: 1,
  });

  expect(transport).not.toHaveBeenCalled();
  expect(await status(env, "fresh")).toBe("pending");
  expect(await status(env, "stale")).toBe("expired");
});
