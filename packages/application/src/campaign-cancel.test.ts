import { Campaigns } from "@tx-agent-kit/email";
import {
  dbLayer,
  provideScoped,
  run,
  type DatabaseBinding,
  type DomainError,
} from "@tx-agent-kit/runtime";
import { Effect, Layer } from "effect";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sweepCampaigns } from "./email-jobs";
import { memoryD1 } from "./memory-d1.test-support";

let harness: Effect.Success<ReturnType<typeof memoryD1>>;
beforeEach(async () => {
  harness = await run(memoryD1());
});
afterEach(() => run(harness.dispose));

const campaigns = <A>(
  use: (service: Campaigns["Service"]) => Effect.Effect<A, DomainError>,
) =>
  run(
    provideScoped(
      Campaigns.use(use),
      Campaigns.Live.pipe(
        Layer.provide(
          dbLayer(harness.env.CONTROL_DB, harness.env.SHARD_0, "tenant-1"),
        ),
      ),
    ),
  );

const steps = [
  { delayMs: 0, subject: "One", body: "First" },
  { delayMs: 0, subject: "Two", body: "Second" },
];

/** Runs `before` just ahead of the next batch, as a concurrent request would. */
const interleaved = (
  database: DatabaseBinding,
  before: () => Promise<void>,
): DatabaseBinding => ({
  prepare: (query) => database.prepare(query),
  batch: async (statements) => {
    await before();
    return database.batch(statements);
  },
  exec: (query) => database.exec(query),
  withSession: (constraint) => database.withSession(constraint),
  dump: () => database.dump(),
});

const enrollment = () =>
  harness.env.SHARD_0.prepare(
    "SELECT step, completed_at FROM email_enrollments WHERE tenant_id = 'tenant-1'",
  ).first<{ step: number; completed_at: number | null }>();

const sends = () =>
  harness.env.SHARD_0.prepare(
    "SELECT id FROM email_sends WHERE tenant_id = 'tenant-1'",
  )
    .all()
    .then((rows) => rows.results.length);

it("stops enrolling recipients once a campaign is cancelled", async () => {
  const campaign = await campaigns((s) =>
    s.create({ name: "Welcome", trigger: "organization.created", steps }),
  );
  await campaigns((s) => s.cancel(campaign.id));

  expect(
    await campaigns((s) =>
      s.enrollForTrigger("organization.created", [
        { email: "reader@example.test" },
      ]),
    ),
  ).toBe(0);
  await expect(
    campaigns((s) => s.enroll(campaign.id, "reader@example.test")),
  ).rejects.toMatchObject({ code: "conflict" });
  expect(await enrollment()).toBeNull();
});

it("does not resume or send for an enrollment cancelled while the sweep runs", async () => {
  const campaign = await campaigns((s) =>
    s.create({ name: "Welcome", trigger: "organization.created", steps }),
  );
  await campaigns((s) => s.enroll(campaign.id, "reader@example.test"));

  await run(
    sweepCampaigns(
      interleaved(harness.env.SHARD_0, () =>
        campaigns((s) => s.cancel(campaign.id)).then(() => undefined),
      ),
    ),
  );

  expect((await enrollment())?.completed_at).not.toBeNull();
  expect(await sends()).toBe(0);
});

it("still queues each step and completes an active enrollment", async () => {
  const campaign = await campaigns((s) =>
    s.create({ name: "Welcome", trigger: "organization.created", steps }),
  );
  await campaigns((s) => s.enroll(campaign.id, "reader@example.test"));

  await run(sweepCampaigns(harness.env.SHARD_0));
  expect(await enrollment()).toEqual({ step: 1, completed_at: null });
  await run(sweepCampaigns(harness.env.SHARD_0));

  expect((await enrollment())?.completed_at).not.toBeNull();
  expect(await sends()).toBe(2);
});
