import { beforeEach, expect, it } from "vitest";
import { Effect } from "effect";
import { Credits } from "@tx-agent-kit/credits";
import { Outbox } from "@tx-agent-kit/outbox";
import { NativeJobs } from "@tx-agent-kit/native-jobs";
import { env } from "@tx-agent-kit/runtime/testing";
import { nativeEventId, nativeResumeEventId, run } from "@tx-agent-kit/runtime";
import { createApplication } from "./application";
import { inTenant, resolveTenant } from "./context";
import {
  expiredReservations,
  pruneTransientRecords,
  releaseExpiredReservation,
} from "./maintenance-jobs";
import {
  prepareNativeJob,
  settleNativeJob,
  loadNativeDispatch,
  acceptNativeDelivery,
} from "./native-jobs";
let tenantId: string, otherTenant: string;
let actor: { userId: string; headers: Headers };
const testEnv = {
  ...env,
  TEMPORAL_ENABLED: "true",
  NATIVE_BRIDGE_SECRET: "test-native-bridge-secret-at-least-32-characters",
};
let app: ReturnType<typeof createApplication>;
const service = <A>(
  action: (
    s: typeof NativeJobs.Service,
  ) => Effect.Effect<A, import("@tx-agent-kit/runtime").DomainError>,
  tenant = tenantId,
) => inTenant(testEnv, tenant, NativeJobs.use(action), NativeJobs.Live);
const credit = <A>(
  action: (
    s: typeof Credits.Service,
  ) => Effect.Effect<A, import("@tx-agent-kit/runtime").DomainError>,
) => inTenant(testEnv, tenantId, Credits.use(action), Credits.Live);
const input = () => ({
  id: crypto.randomUUID(),
  target: "rendering" as const,
  kind: "smoke",
  input: { hello: "world", nested: { b: 2, a: 1 } },
  credits: 3,
  deadlineAt: Date.now() + 60000,
});
beforeEach(async () => {
  app = createApplication(testEnv);
  const login = await app.auth.api.signUpEmail({
    body: {
      email: crypto.randomUUID() + "@example.test",
      name: "Native jobs",
      password: "native-test-password-123",
    },
  });
  actor = {
    userId: login.user.id,
    headers: new Headers({ authorization: `Bearer ${login.token}` }),
  };
  tenantId = (
    await run(
      app.execute(
        "createOrganization",
        { name: "Native", slug: crypto.randomUUID() },
        actor,
      ),
    )
  ).id;
  otherTenant = (
    await run(
      app.execute(
        "createOrganization",
        { name: "Other", slug: crypto.randomUUID() },
        actor,
      ),
    )
  ).id;
  await run(credit((s) => s.grant("native-fixture", 50)));
});
it("reserves before dispatch, scopes receipts by consumer and settles completion once", async () => {
  const request = input();
  await run(service((s) => s.request(request)));
  await run(
    service((s) =>
      s.request({
        ...request,
        input: { nested: { a: 1, b: 2 }, hello: "world" },
      }),
    ),
  );
  const ready = await run(prepareNativeJob(testEnv, tenantId, request.id));
  expect(ready.status).toBe("ready");
  expect((await run(credit((s) => s.account()))).balance).toBe(47);
  const { placement } = await run(resolveTenant(testEnv, tenantId));
  const message = {
    eventId: nativeEventId("requested", tenantId, request.id),
    tenantId,
    databaseId: placement.databaseId,
  };
  expect((await run(loadNativeDispatch(testEnv, message))).job.id).toBe(
    request.id,
  );
  await run(acceptNativeDelivery(testEnv, message));
  const [event] = await run(
    inTenant(
      testEnv,
      tenantId,
      Outbox.use((s) => s.get(message.eventId)),
      Outbox.Live,
    ),
  );
  expect(event.publishedAt).toBeNull();
  await run(service((s) => s.complete(request.id, "succeeded", { ok: true })));
  await run(settleNativeJob(testEnv, tenantId, request.id));
  await run(settleNativeJob(testEnv, tenantId, request.id));
  expect(
    (await run(credit((s) => s.usage()))).filter(
      (row) => row.reservationId === request.id,
    ),
  ).toHaveLength(1);
  expect((await run(credit((s) => s.account()))).balance).toBe(47);
});
it("cancels with durable completion and rejects changed retries, wrong tenant and stale placement", async () => {
  const request = input();
  await run(service((s) => s.request(request)));
  await run(prepareNativeJob(testEnv, tenantId, request.id));
  await expect(
    run(service((s) => s.request({ ...request, credits: 4 }))),
  ).rejects.toMatchObject({ code: "conflict" });
  await expect(
    run(service((s) => s.get(request.id), otherTenant)),
  ).rejects.toMatchObject({ code: "not_found" });
  await expect(
    run(
      loadNativeDispatch(testEnv, {
        eventId: nativeEventId("requested", tenantId, request.id),
        tenantId,
        databaseId: "wrong",
      }),
    ),
  ).rejects.toMatchObject({ code: "conflict" });
  await run(service((s) => s.cancel(request.id)));
  const result = await run(
    service((s) => s.complete(request.id, "succeeded", { ok: true })),
  );
  expect(result.status).toBe("cancelled");
  await run(settleNativeJob(testEnv, tenantId, request.id));
  expect((await run(credit((s) => s.account()))).balance).toBe(50);
  const [event] = await run(
    inTenant(
      testEnv,
      tenantId,
      Outbox.use((s) => s.get(nativeEventId("completed", tenantId, request.id))),
      Outbox.Live,
    ),
  );
  expect(event.type).toBe("native.completed");
});
it("expires lost completions and never charges a job without an accepted success", async () => {
  const request = { ...input(), deadlineAt: Date.now() + 1000 };
  await run(service((s) => s.request(request)));
  await run(prepareNativeJob(testEnv, tenantId, request.id));
  await new Promise((resolve) => setTimeout(resolve, 1050));
  await expect(
    run(service((s) => s.complete(request.id, "succeeded", {}))),
  ).rejects.toMatchObject({ code: "conflict" });
  const job = await run(settleNativeJob(testEnv, tenantId, request.id));
  expect(job.status).toBe("cancelled");
  expect((await run(credit((s) => s.account()))).balance).toBe(50);
});

it("rejects racing incompatible completions and preserves the winning durable result", async () => {
  const request = input();
  await run(service((s) => s.request(request)));
  await run(prepareNativeJob(testEnv, tenantId, request.id));
  const results = await Promise.allSettled([
    run(service((s) => s.complete(request.id, "succeeded", { winner: "a" }))),
    run(service((s) => s.complete(request.id, "succeeded", { winner: "b" }))),
  ]);
  expect(
    results.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(
    1,
  );
  await run(settleNativeJob(testEnv, tenantId, request.id));
  expect(
    (await run(credit((s) => s.usage()))).filter(
      (row) => row.reservationId === request.id,
    ),
  ).toHaveLength(1);
});

it("requires current credentials for native requests", async () => {
  await expect(
    run(app.execute("requestNativeJob", { tenantId, ...input() })),
  ).rejects.toMatchObject({ code: "unauthorized" });
});
it("pauses metered work durably and funds an idempotent approval before publishing its resume event", async () => {
  const { executeNativeMeter } = await import("./metered-jobs");
  const job = { ...input(), id: "j".repeat(128) };
  const { credits: _credits, ...base } = job;
  await run(
    app.execute(
      "requestNativeJob",
      {
        tenantId,
        ...base,
        billing: {
          mode: "metered",
          budgetCredits: 10,
          pricingPolicyId: "standard-v1",
        },
      },
      actor,
    ),
  );
  await run(prepareNativeJob(testEnv, tenantId, job.id));
  const { placement } = await run(resolveTenant(testEnv, tenantId));
  const message = {
    tenantId,
    databaseId: placement.databaseId,
    eventId: nativeEventId("requested", tenantId, job.id),
  };
  expect(
    (
      await run(
        executeNativeMeter(testEnv, message, {
          action: "allocate",
          actionId: "large",
          operation: "fake",
          maxCredits: 20,
        }),
      )
    ).value,
  ).toBeNull();
  await run(
    executeNativeMeter(testEnv, message, {
      action: "pause",
      requestedBudgetCredits: 20,
      checkpoint: { next: "large" },
    }),
  );
  expect((await run(service((s) => s.get(job.id)))).status).toBe(
    "awaiting_approval",
  );
  const details = await run(
    app.execute("nativeBudget", { tenantId, id: job.id }, actor),
  );
  const request = details.requests[0];
  await expect(
    run(
      app.execute(
        "approveNativeBudget",
        {
          tenantId,
          id: job.id,
          requestId: request.id,
          expectedRevision: 0,
          newBudgetCredits: 15,
        },
        actor,
      ),
    ),
  ).rejects.toMatchObject({ code: "conflict" });
  const approval = {
    tenantId,
    id: job.id,
    requestId: request.id,
    expectedRevision: 0,
    newBudgetCredits: 30,
  };
  await run(app.execute("approveNativeBudget", approval, actor));
  await run(app.execute("approveNativeBudget", approval, actor));
  expect((await run(credit((s) => s.account()))).balance).toBe(20);
  const resume = await run(
    loadNativeDispatch(testEnv, {
      ...message,
      eventId: await nativeResumeEventId(job.id, request.id, tenantId),
    }),
  );
  expect(resume.event.type).toBe("native.resumed");
  expect(resume.job.status).toBe("ready");
  expect(resume.job.checkpoint).toEqual({ next: "large" });
  expect(resume.job.deadlineAt).toBe(job.deadlineAt);
  await run(service((s) => s.cancel(job.id)));
  await run(settleNativeJob(testEnv, tenantId, job.id));
  expect((await run(credit((s) => s.account()))).balance).toBe(50);
});
it("lets members inspect budgets while requiring an administrator for decisions", async () => {
  const { connect } = await import("@tx-agent-kit/runtime");
  const { member } = await import("@tx-agent-kit/organization");
  const { createMemberFactory } =
    await import("@tx-agent-kit/organization/testing");
  const job = input(),
    { credits: _credits, ...base } = job;
  await run(
    app.execute(
      "requestNativeJob",
      {
        tenantId,
        ...base,
        billing: {
          mode: "metered",
          budgetCredits: 10,
          pricingPolicyId: "standard-v1",
        },
      },
      actor,
    ),
  );
  await run(prepareNativeJob(testEnv, tenantId, job.id));
  const login = await app.auth.api.signUpEmail({
    body: {
      email: `${crypto.randomUUID()}@example.test`,
      name: "Member",
      password: "native-member-password-123",
    },
  });
  await connect(testEnv.CONTROL_DB)
    .insert(member)
    .values(
      createMemberFactory({
        organizationId: tenantId,
        userId: login.user.id,
        role: "member",
      }),
    );
  const reader = {
    userId: login.user.id,
    headers: new Headers({ authorization: `Bearer ${login.token}` }),
  };
  expect(
    (await run(app.execute("nativeBudget", { tenantId, id: job.id }, reader)))
      .budget.limitCredits,
  ).toBe(10);
  await expect(
    run(
      app.execute(
        "approveNativeBudget",
        {
          tenantId,
          id: job.id,
          requestId: "fake",
          expectedRevision: 0,
          newBudgetCredits: 20,
        },
        reader,
      ),
    ),
  ).rejects.toMatchObject({ code: "forbidden" });
});
it("rejects unknown pricing policies including object prototype names", async () => {
  const { credits: _credits, ...job } = input();
  for (const pricingPolicyId of ["missing", "__proto__", "constructor"])
    await expect(
      run(
        app.execute(
          "requestNativeJob",
          {
            tenantId,
            ...job,
            billing: { mode: "metered", budgetCredits: 10, pricingPolicyId },
          },
          actor,
        ),
      ),
    ).rejects.toMatchObject({ code: "invalid" });
});

it("forbids org admins from pre-reserving, releasing, or zero-committing native job reservations", async () => {
  const preReserveId = crypto.randomUUID();
  await expect(
    run(
      app.execute(
        "reserveCredits",
        {
          tenantId,
          id: preReserveId,
          amount: 3,
          operation: "native:rendering:smoke",
        },
        actor,
      ),
    ),
  ).rejects.toMatchObject({ code: "forbidden" });
  expect((await run(credit((s) => s.account()))).balance).toBe(50);

  const request = input();
  await run(service((s) => s.request(request)));
  await run(prepareNativeJob(testEnv, tenantId, request.id));
  expect((await run(credit((s) => s.account()))).balance).toBe(47);

  await expect(
    run(app.execute("releaseCredits", { tenantId, id: request.id }, actor)),
  ).rejects.toMatchObject({ code: "forbidden" });

  await expect(
    run(
      app.execute(
        "commitCredits",
        { tenantId, id: request.id, amount: 0 },
        actor,
      ),
    ),
  ).rejects.toMatchObject({ code: "forbidden" });

  expect((await run(credit((s) => s.account()))).balance).toBe(47);
});

it("never releases active ready or succeeded native job reservations via expiredReservations or releaseExpiredInternal", async () => {
  const readyJob = input();
  const succeededJob = input();
  const abandonedReservationId = crypto.randomUUID();
  await run(service((s) => s.request(readyJob)));
  await run(prepareNativeJob(testEnv, tenantId, readyJob.id));
  await run(service((s) => s.request(succeededJob)));
  await run(prepareNativeJob(testEnv, tenantId, succeededJob.id));
  await run(
    service((s) => s.complete(succeededJob.id, "succeeded", { done: true })),
  );
  await run(credit((s) => s.reserve(abandonedReservationId, 5, "custom:work")));
  // Balance: 50 - 3 (readyJob) - 3 (succeededJob) - 5 (abandoned) = 39
  expect((await run(credit((s) => s.account()))).balance).toBe(39);

  const past = Date.now() - 60_000;
  await env.SHARD_0.prepare(
    "UPDATE credit_reservations SET expires_at = ? WHERE tenant_id = ? AND id IN (?, ?, ?)",
  )
    .bind(past, tenantId, readyJob.id, succeededJob.id, abandonedReservationId)
    .run();

  const expired = await run(expiredReservations(env.SHARD_0));
  const tenantExpiredIds = expired
    .filter((row) => row.tenant_id === tenantId)
    .map((row) => row.id);
  expect(tenantExpiredIds).not.toContain(readyJob.id);
  expect(tenantExpiredIds).not.toContain(succeededJob.id);
  expect(tenantExpiredIds).toContain(abandonedReservationId);

  // Even calling releaseExpiredReservation / releaseExpiredInternal directly on active or succeeded
  // native jobs must atomically no-op and never refund credits!
  const readyAttempt = await run(
    releaseExpiredReservation(env.SHARD_0, testEnv, {
      id: readyJob.id,
      tenant_id: tenantId,
    }),
  );
  expect(readyAttempt).toEqual({ released: false });

  const succeededAttempt = await run(
    releaseExpiredReservation(env.SHARD_0, testEnv, {
      id: succeededJob.id,
      tenant_id: tenantId,
    }),
  );
  expect(succeededAttempt).toEqual({ released: false });

  // Abandoned custom reservation IS released cleanly.
  const customAttempt = await run(
    releaseExpiredReservation(env.SHARD_0, testEnv, {
      id: abandonedReservationId,
      tenant_id: tenantId,
    }),
  );
  expect(customAttempt).toEqual({ released: true });
  expect((await run(credit((s) => s.account()))).balance).toBe(44);
});

it("allows two tenants on the same shard to create and run native_jobs with the same id without collision", async () => {
  const sharedJobId = `shared-job-${crypto.randomUUID()}`;
  const deadline = Date.now() + 60_000;
  await run(
    inTenant(
      testEnv,
      otherTenant,
      Credits.use((s) => s.grant("other-shared-seed", 50)),
      Credits.Live,
    ),
  );

  const jobA = await run(
    service(
      (s) =>
        s.request({
          id: sharedJobId,
          target: "rendering",
          kind: "smoke",
          input: { tenant: "A" },
          credits: 4,
          deadlineAt: deadline,
        }),
      tenantId,
    ),
  );
  const jobB = await run(
    service(
      (s) =>
        s.request({
          id: sharedJobId,
          target: "rendering",
          kind: "smoke",
          input: { tenant: "B" },
          credits: 6,
          deadlineAt: deadline,
        }),
      otherTenant,
    ),
  );
  expect(jobA.id).toBe(sharedJobId);
  expect(jobA.tenantId).toBe(tenantId);
  expect(jobB.id).toBe(sharedJobId);
  expect(jobB.tenantId).toBe(otherTenant);

  await run(prepareNativeJob(testEnv, tenantId, sharedJobId));
  await run(prepareNativeJob(testEnv, otherTenant, sharedJobId));

  await run(
    service((s) => s.complete(sharedJobId, "succeeded", { from: "A" }), tenantId),
  );
  await run(settleNativeJob(testEnv, tenantId, sharedJobId));

  // Tenant A succeeded and committed 4 credits; Tenant B remains ready with 6 credits reserved.
  expect((await run(service((s) => s.get(sharedJobId), tenantId))).status).toBe(
    "succeeded",
  );
  expect(
    (await run(service((s) => s.get(sharedJobId), otherTenant))).status,
  ).toBe("ready");
  expect((await run(credit((s) => s.account()))).balance).toBe(46);
  expect(
    (
      await run(
        inTenant(
          testEnv,
          otherTenant,
          Credits.use((s) => s.account()),
          Credits.Live,
        ),
      )
    ).balance,
  ).toBe(44);
});

it("isolates cross-tenant event_deliveries and correlates tenant_id when pruning domain_events", async () => {
  const sharedEventId = `shared-event-${crypto.randomUUID()}`;
  const oldTime = Date.now() - 40 * 86400000;

  await run(
    inTenant(
      testEnv,
      tenantId,
      Outbox.use((s) => s.delivered(sharedEventId, "temporal")),
      Outbox.Live,
    ),
  );
  await run(
    inTenant(
      testEnv,
      otherTenant,
      Outbox.use((s) => s.deliveryFailed(sharedEventId, 1)),
      Outbox.Live,
    ),
  );

  // Tenant A's accepted receipt must not be overwritten by Tenant B's failure on the same eventId.
  const [deliveryA] = await run(
    inTenant(
      testEnv,
      tenantId,
      Outbox.use((s) => s.delivery(sharedEventId, "temporal")),
      Outbox.Live,
    ),
  );
  const [deliveryB] = await run(
    inTenant(
      testEnv,
      otherTenant,
      Outbox.use((s) => s.delivery(sharedEventId, "temporal")),
      Outbox.Live,
    ),
  );
  expect(deliveryA?.status).toBe("accepted");
  expect(deliveryB?.status).toBe("pending");

  // Native domain_events are tenant-namespaced and pruneTransientRecords correlates tenant_id.
  const jobIdB = crypto.randomUUID();
  const reqB = { ...input(), id: jobIdB };
  await run(
    inTenant(
      testEnv,
      otherTenant,
      Credits.use((s) => s.grant("other-seed", 50)),
      Credits.Live,
    ),
  );
  await run(service((s) => s.request(reqB), otherTenant));
  await run(prepareNativeJob(testEnv, otherTenant, jobIdB));

  // Insert an old accepted delivery owned by tenantId referencing otherTenant's eventIdB.
  // pruneTransientRecords MUST correlate tenant_id and never delete otherTenant's domain_events row.
  const eventIdB = nativeEventId("requested", otherTenant, jobIdB);
  await env.SHARD_0.prepare(
    "INSERT INTO event_deliveries (id, tenant_id, event_id, consumer, status, attempts, next_attempt_at, accepted_at) VALUES (?, ?, ?, 'temporal', 'accepted', 1, 0, ?)",
  )
    .bind(`${tenantId}:temporal:${eventIdB}`, tenantId, eventIdB, oldTime)
    .run();
  await run(pruneTransientRecords(env.SHARD_0));
  const [stillPresentForB] = await run(
    inTenant(
      testEnv,
      otherTenant,
      Outbox.use((s) => s.get(eventIdB)),
      Outbox.Live,
    ),
  );
  expect(stillPresentForB).toBeDefined();
});

it("only resumes a metered native job after all uncertain actions are reconciled", async () => {
  const { executeNativeMeter } = await import("./metered-jobs");
  const { credits: _credits, ...base } = input();
  await run(
    app.execute(
      "requestNativeJob",
      {
        tenantId,
        ...base,
        billing: {
          mode: "metered",
          budgetCredits: 20,
          pricingPolicyId: "standard-v1",
        },
      },
      actor,
    ),
  );
  await run(prepareNativeJob(testEnv, tenantId, base.id));
  const { placement } = await run(resolveTenant(testEnv, tenantId));
  const message = {
    tenantId,
    databaseId: placement.databaseId,
    eventId: nativeEventId("requested", tenantId, base.id),
  };

  // Allocate and claim both concurrent provider actions while budget is active, then mark both uncertain.
  for (const actionId of ["a1", "a2"]) {
    await run(
      executeNativeMeter(testEnv, message, {
        action: "allocate",
        actionId,
        operation: "model",
        maxCredits: 5,
      }),
    );
    await run(
      executeNativeMeter(testEnv, message, { action: "claim", actionId }),
    );
  }
  for (const actionId of ["a1", "a2"]) {
    await run(
      executeNativeMeter(testEnv, message, { action: "uncertain", actionId }),
    );
  }
  await run(service((s) => s.checkpoint(base.id, { step: 1 }, true)));
  expect((await run(service((s) => s.get(base.id)))).status).toBe(
    "awaiting_approval",
  );

  // Reconciling only a1 leaves a2 uncertain: budget stays in reconciliation and job MUST NOT resume!
  const afterFirst = await run(
    app.execute(
      "reconcileNativeUsage",
      {
        tenantId,
        id: base.id,
        actionId: "a1",
        actualCredits: 2,
        evidence: "inv-a1",
      },
      actor,
    ),
  );
  expect(afterFirst.status).toBe("reconciliation");
  expect((await run(service((s) => s.get(base.id)))).status).toBe(
    "awaiting_approval",
  );
  const [prematureResume] = await run(
    inTenant(
      testEnv,
      tenantId,
      Outbox.use((s) =>
        s.get(nativeEventId("requested", tenantId, base.id)),
      ),
      Outbox.Live,
    ),
  );
  expect(prematureResume).toBeDefined();
  const [noResumeEvent] = await run(
    inTenant(
      testEnv,
      tenantId,
      Outbox.use((s) =>
        Effect.promise(() =>
          nativeResumeEventId(base.id, "reconcile:a1", tenantId),
        ).pipe(Effect.flatMap((eventId) => s.get(eventId))),
      ),
      Outbox.Live,
    ),
  );
  expect(noResumeEvent).toBeUndefined();

  // Reconciling a2 completes reconciliation: budget becomes active and job resumes!
  const afterSecond = await run(
    app.execute(
      "reconcileNativeUsage",
      {
        tenantId,
        id: base.id,
        actionId: "a2",
        actualCredits: 3,
        evidence: "inv-a2",
      },
      actor,
    ),
  );
  expect(afterSecond.status).toBe("active");
  expect((await run(service((s) => s.get(base.id)))).status).toBe("ready");
  const resumeEventId = await nativeResumeEventId(
    base.id,
    "reconcile:a2",
    tenantId,
  );
  const resumed = await run(
    loadNativeDispatch(testEnv, { ...message, eventId: resumeEventId }),
  );
  expect(resumed.event.type).toBe("native.resumed");
});
