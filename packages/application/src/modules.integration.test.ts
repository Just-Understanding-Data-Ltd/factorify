import { run } from "@tx-agent-kit/runtime";
import { env } from "@tx-agent-kit/runtime/testing";
import { expect, it, vi } from "vitest";
import { createApplication } from "./application";
import { sweepAutomations } from "./automation-jobs";
import { sendPendingEmails, sweepCampaigns } from "./email-jobs";
import { enrollEventCampaigns } from "./event-jobs";
const fixture = async () => {
  const enabled = { ...env, ENABLED_MODULES: "campaigns,automations" },
    app = createApplication(enabled);
  const signup = await app.auth.api.signUpEmail({
    body: {
      name: "Modules",
      email: crypto.randomUUID() + "@example.test",
      password: "modules-password-123",
    },
  });
  const actor = {
    userId: signup.user.id,
    headers: new Headers({ authorization: "Bearer " + signup.token }),
  };
  const org = await run(
    app.execute(
      "createOrganization",
      { name: "Modules", slug: crypto.randomUUID() },
      actor,
    ),
  );
  return { app, actor, org, email: signup.user.email, enabled };
};
it("enrolls matching event campaigns once, suppresses unsubscribed email and keeps local sends off providers", async () => {
  const { app, actor, org, email, enabled } = await fixture(),
    foreign = await fixture();
  const campaign = await run(
    app.execute(
      "createCampaign",
      {
        tenantId: org.id,
        name: "Welcome",
        trigger: "organization.created",
        steps: [{ delayMs: 0, subject: "Welcome", body: "Start here" }],
      },
      actor,
    ),
  );
  expect(
    await run(
      enrollEventCampaigns(env, org.id, { type: "organization.created" }, [
        { email },
      ]),
    ),
  ).toEqual({ enrolled: 0 });
  expect(
    await run(
      enrollEventCampaigns(enabled, org.id, { type: "organization.created" }, [
        { email },
      ]),
    ),
  ).toEqual({ enrolled: 1 });
  expect(
    await run(
      enrollEventCampaigns(enabled, org.id, { type: "organization.created" }, [
        { email },
      ]),
    ),
  ).toEqual({ enrolled: 0 });
  expect(
    await run(
      enrollEventCampaigns(
        enabled,
        foreign.org.id,
        { type: "organization.created" },
        [{ email }],
      ),
    ),
  ).toEqual({ enrolled: 0 });
  await run(sweepCampaigns(env.SHARD_0));
  const sends = await env.SHARD_0.prepare(
    "SELECT id,status FROM email_sends WHERE tenant_id = ?",
  )
    .bind(org.id)
    .all<{
      id: string;
      status: string;
    }>();
  expect(sends.results).toHaveLength(1);
  await run(
    app.execute(
      "setEmailPreferences",
      { tenantId: org.id, subscribed: false },
      actor,
    ),
  );
  const previewId = crypto.randomUUID();
  await env.SHARD_0.prepare(
    "INSERT INTO email_sends (id,tenant_id,recipient,subject,body,status,created_at) VALUES (?,?,?,?,?,'pending',?)",
  )
    .bind(
      previewId,
      org.id,
      foreign.email,
      "Preview",
      "Local preview",
      Date.now(),
    )
    .run();
  const transport = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("External effects forbidden"));
  try {
    await run(
      sendPendingEmails(env.SHARD_0, {
        ...enabled,
        RESEND_API_KEY: "test-unused",
        EMAIL_FROM: "local@example.test",
      }),
    );
    expect(transport).not.toHaveBeenCalled();
  } finally {
    transport.mockRestore();
  }
  expect(
    await env.SHARD_0.prepare("SELECT status FROM email_sends WHERE id = ?")
      .bind(sends.results[0].id)
      .first(),
  ).toMatchObject({ status: "suppressed" });
  expect(
    await env.SHARD_0.prepare(
      "SELECT status,provider_id FROM email_sends WHERE id = ?",
    )
      .bind(previewId)
      .first(),
  ).toMatchObject({ status: "sent", provider_id: "local-preview" });
  await run(
    app.execute("cancelCampaign", { tenantId: org.id, id: campaign.id }, actor),
  );
});
it("runs due automations idempotently and honors pause and module defaults", async () => {
  const { app, actor, org, enabled } = await fixture();
  const automation = await run(
    app.execute(
      "createAutomation",
      {
        tenantId: org.id,
        name: "Weekly reminder",
        action: "notification",
        intervalMs: 60000,
      },
      actor,
    ),
  );
  await env.SHARD_0.prepare(
    "UPDATE automations SET next_run_at = ? WHERE tenant_id = ? AND id = ?",
  )
    .bind(Date.now() - 1, org.id, automation.id)
    .run();
  expect(await run(sweepAutomations(env.SHARD_0, env))).toEqual({ ran: 0 });
  await run(sweepAutomations(env.SHARD_0, enabled));
  await run(sweepAutomations(env.SHARD_0, enabled));
  expect(
    await run(
      app.execute(
        "automationHistory",
        { tenantId: org.id, id: automation.id },
        actor,
      ),
    ),
  ).toHaveLength(1);
  await run(
    app.execute(
      "pauseAutomation",
      { tenantId: org.id, id: automation.id, enabled: false },
      actor,
    ),
  );
  await env.SHARD_0.prepare(
    "UPDATE automations SET next_run_at = 0 WHERE tenant_id = ? AND id = ?",
  )
    .bind(org.id, automation.id)
    .run();
  await run(sweepAutomations(env.SHARD_0, enabled));
  expect(
    await run(
      app.execute(
        "automationHistory",
        { tenantId: org.id, id: automation.id },
        actor,
      ),
    ),
  ).toHaveLength(1);
});
