import { env } from "@tx-agent-kit/runtime/testing";
import { expect, it } from "vitest";
import { run } from "@tx-agent-kit/runtime";
import { createApplication } from "../application";

it("queues: authenticated CRUD validates scope and empty updates", async () => {
  const app = createApplication(env);
  const login = await app.auth.api.signUpEmail({
    body: {
      email: crypto.randomUUID() + "@example.test",
      name: "Builder",
      password: "scaffold-test-password-123",
    },
  });
  const actor = {
    userId: login.user.id,
    headers: new Headers({ authorization: "Bearer " + login.token }),
  };
  const org = await run(
    app.execute(
      "createOrganization",
      { name: "Scaffold test", slug: crypto.randomUUID() },
      actor,
    ),
  );
  
  const context = {
    tenantId: org.id,
  };
  const row = await run(
    app.execute("queues_create", { ...context, slug: 'example', name: 'example', kind: 'example', status: 'example', priorityPolicy: 'example', minConcurrency: 1, maxConcurrency: 1, currentCwnd: 1, ssthresh: 1, rttMinMs: 1, rttEwmaMs: 1, lastSignal: 'example', configJson: 'example' }, actor),
  );
  expect(
    (await run(app.execute("queues_list", context, actor))).items.map(
      (r) => r.id,
    ),
  ).toContain(row.id);
  await expect(
    run(app.execute("queues_list", { ...context, tenantId: "foreign" }, actor)),
  ).rejects.toMatchObject({ code: "forbidden" });
  await expect(
    run(app.execute("queues_update", { ...context, id: row.id }, actor)),
  ).rejects.toMatchObject({ code: "invalid" });
  
  await run(
    app.execute("queues_update", { ...context, id: row.id, slug: 'example', name: 'example', kind: 'example', status: 'example', priorityPolicy: 'example', minConcurrency: 1, maxConcurrency: 1, currentCwnd: 1, ssthresh: 1, rttMinMs: 1, rttEwmaMs: 1, lastSignal: 'example', configJson: 'example' }, actor),
  );
  await run(app.execute("queues_remove", { ...context, id: row.id }, actor));
  expect((await run(app.execute("queues_list", context, actor))).items).toEqual(
    [],
  );
});
