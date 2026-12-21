import { env } from "@tx-agent-kit/runtime/testing";
import { expect, it } from "vitest";
import { run } from "@tx-agent-kit/runtime";
import { createApplication } from "../application";

it("factory-runs: authenticated CRUD validates scope and empty updates", async () => {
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
    app.execute("factory_runs_create", { ...context, slug: 'example', factoryId: 'example', queueId: 'example', armId: 'example', status: 'example', currentStage: 'example', outputType: 'example', artifactUri: 'example', artifactSha256: 'example', manifestJson: 'example', stageStateJson: 'example', score0to100: 1, costMillicents: 1, durationMs: 1, errorMessage: 'example' }, actor),
  );
  expect(
    (await run(app.execute("factory_runs_list", context, actor))).items.map(
      (r) => r.id,
    ),
  ).toContain(row.id);
  await expect(
    run(app.execute("factory_runs_list", { ...context, tenantId: "foreign" }, actor)),
  ).rejects.toMatchObject({ code: "forbidden" });
  await expect(
    run(app.execute("factory_runs_update", { ...context, id: row.id }, actor)),
  ).rejects.toMatchObject({ code: "invalid" });
  
  await run(
    app.execute("factory_runs_update", { ...context, id: row.id, slug: 'example', factoryId: 'example', queueId: 'example', armId: 'example', status: 'example', currentStage: 'example', outputType: 'example', artifactUri: 'example', artifactSha256: 'example', manifestJson: 'example', stageStateJson: 'example', score0to100: 1, costMillicents: 1, durationMs: 1, errorMessage: 'example' }, actor),
  );
  await run(app.execute("factory_runs_remove", { ...context, id: row.id }, actor));
  expect((await run(app.execute("factory_runs_list", context, actor))).items).toEqual(
    [],
  );
});
