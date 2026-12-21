import { env } from "@tx-agent-kit/runtime/testing";
import { expect, it } from "vitest";
import { run } from "@tx-agent-kit/runtime";
import { createApplication } from "../application";

it("factories: authenticated CRUD validates scope and empty updates", async () => {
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
    app.execute("factories_create", { ...context, slug: 'example', name: 'example', version: 'example', outputType: 'example', status: 'example', stagesJson: 'example', armSpaceJson: 'example', banditPolicyJson: 'example', defaultRubricIdsJson: 'example' }, actor),
  );
  expect(
    (await run(app.execute("factories_list", context, actor))).items.map(
      (r) => r.id,
    ),
  ).toContain(row.id);
  await expect(
    run(app.execute("factories_list", { ...context, tenantId: "foreign" }, actor)),
  ).rejects.toMatchObject({ code: "forbidden" });
  await expect(
    run(app.execute("factories_update", { ...context, id: row.id }, actor)),
  ).rejects.toMatchObject({ code: "invalid" });
  
  await run(
    app.execute("factories_update", { ...context, id: row.id, slug: 'example', name: 'example', version: 'example', outputType: 'example', status: 'example', stagesJson: 'example', armSpaceJson: 'example', banditPolicyJson: 'example', defaultRubricIdsJson: 'example' }, actor),
  );
  await run(app.execute("factories_remove", { ...context, id: row.id }, actor));
  expect((await run(app.execute("factories_list", context, actor))).items).toEqual(
    [],
  );
});
