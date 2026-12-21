import { run } from "@tx-agent-kit/runtime";
import { env } from "@tx-agent-kit/runtime/testing";
import { assert, expect, it } from "vitest";
import { createApplication } from "./index";
it("runs organization and workspace operations directly with shared authorization", async () => {
  const app = createApplication(env);
  const email = `${crypto.randomUUID()}@example.test`;
  const result = await app.auth.api.signUpEmail({
    body: { name: "Builder", email, password: "application-test-password-123" },
  });
  const actor = {
    userId: result.user.id,
    headers: new Headers({ authorization: `Bearer ${result.token}` }),
  };
  const org = await run(
    app.execute(
      "createOrganization",
      { name: "Direct application", slug: crypto.randomUUID() },
      actor,
    ),
  );
  const teams = await run(
    app.execute("listWorkspaces", { tenantId: org.id }, actor),
  );
  expect(teams.length).toBeGreaterThan(0);
  const team = await run(
    app.execute(
      "createWorkspace",
      { tenantId: org.id, name: "Feature development" },
      actor,
    ),
  );
  expect(team.id).toBeTruthy();
  await expect(
    run(
      app.execute(
        "listWorkspaces",
        { tenantId: org.id },
        { userId: "foreign", headers: new Headers() },
      ),
    ),
  ).rejects.toThrow();
  await expect(
    run(app.execute("createWorkspace", { tenantId: org.id, name: "" }, actor)),
  ).rejects.toThrow();
});
it("enforces workspace assignment, API key scope, revocation and owner protections", async () => {
  const app = createApplication(env);
  const create = async () => {
    const result = await app.auth.api.signUpEmail({
      body: {
        name: "Builder",
        email: crypto.randomUUID() + "@example.test",
        password: "application-test-password-123",
      },
    });
    return {
      userId: result.user.id,
      headers: new Headers({ authorization: `Bearer ${result.token}` }),
    };
  };
  const owner = await create(),
    person = await create();
  const org = await run(
    app.execute(
      "createOrganization",
      { name: "Permissions", slug: crypto.randomUUID() },
      owner,
    ),
  );
  await app.auth.api.addMember({
    body: { organizationId: org.id, userId: person.userId, role: "member" },
  });
  const teams = await run(
    app.execute("listWorkspaces", { tenantId: org.id }, owner),
  );
  await expect(
    run(
      app.execute(
        "getWorkspace",
        { tenantId: org.id, id: teams[0].id },
        person,
      ),
    ),
  ).rejects.toThrow();
  await run(
    app.execute(
      "assignWorkspaceMember",
      { tenantId: org.id, id: teams[0].id, userId: person.userId },
      owner,
    ),
  );
  expect(
    (
      await run(
        app.execute(
          "getWorkspace",
          { tenantId: org.id, id: teams[0].id },
          person,
        ),
      )
    ).id,
  ).toBe(teams[0].id);
  await expect(
    run(
      app.execute(
        "createWorkspace",
        { tenantId: org.id, name: "Forbidden" },
        person,
      ),
    ),
  ).rejects.toThrow();
  const key = await run(
    app.execute(
      "createApiKey",
      { tenantId: org.id, name: "Read only", operations: ["getCreditAccount"] },
      owner,
    ),
  );
  const principal = await run(
    app.authenticate(new Headers({ authorization: `Bearer ${key.key}` })),
  );
  expect(principal).toBeTruthy();
  expect(
    (
      await run(
        app.execute("getCreditAccount", { tenantId: org.id }, principal),
      )
    ).balance,
  ).toBe(0);
  await expect(
    run(app.execute("getCreditAccount", { tenantId: "foreign" }, principal)),
  ).rejects.toThrow();
  await expect(
    run(
      app.execute(
        "reserveCredits",
        { tenantId: org.id, id: "no", amount: 1, operation: "test" },
        principal,
      ),
    ),
  ).rejects.toThrow();
  await run(
    app.execute("revokeApiKey", { tenantId: org.id, id: key.id }, owner),
  );
  expect(
    await run(
      app.authenticate(new Headers({ authorization: `Bearer ${key.key}` })),
    ),
  ).toBeUndefined();
  const members = await run(
      app.execute("listMembers", { tenantId: org.id }, owner),
    ),
    ownerRow = members.find(
      (m: { userId: string }) => m.userId === owner.userId,
    );
  assert.exists(ownerRow);
  await expect(
    run(
      app.execute(
        "removeMember",
        { tenantId: org.id, id: ownerRow.id },
        owner,
      ),
    ),
  ).rejects.toThrow();
});
it("gates optional modules and keeps feedback separate from organization membership", async () => {
  const app = createApplication(env),
    result = await app.auth.api.signUpEmail({
      body: {
        name: "Feedback",
        email: crypto.randomUUID() + "@example.test",
        password: "application-test-password-123",
      },
    }),
    actor = {
      userId: result.user.id,
      headers: new Headers({ authorization: `Bearer ${result.token}` }),
    };
  const request = await run(
    app.execute(
      "createFeedback",
      { title: "Standalone feedback", description: "No organization required" },
      actor,
    ),
  );
  expect(
    (await run(app.execute("listFeedback", {}))).some(
      (r: { id: string }) => r.id === request.id,
    ),
  ).toBe(true);
  await expect(
    run(app.execute("adminOrganizations", {}, actor)),
  ).rejects.toThrow();
  await expect(
    run(
      app.execute("feedbackStatus", { id: request.id, status: "done" }, actor),
    ),
  ).rejects.toThrow();
  await Promise.all([
    run(app.execute("voteFeedback", { id: request.id }, actor)),
    run(app.execute("voteFeedback", { id: request.id }, actor)),
  ]);
  const voted = (await run(app.execute("listFeedback", {}))).find(
    (r: { id: string }) => r.id === request.id,
  );
  assert.exists(voted);
  expect(voted.voteCount).toBe(1);
});
