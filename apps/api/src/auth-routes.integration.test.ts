import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { expect, it } from "vitest";
import { run } from "@tx-agent-kit/runtime";
import { env } from "@tx-agent-kit/runtime/testing";
import { createTenantScenario } from "@tx-agent-kit/application/testing";
import { databaseApi } from "./index";

// An organization key acts as the user its metadata names, so nobody may write that metadata: the
// auth library's own key routes, which would let a caller, must never be reachable.
it("never serves the auth library's API key routes, however the path is spelled", async () => {
  const { actor, organization } = await run(
    createTenantScenario(env, { email: `${crypto.randomUUID()}@example.test` }),
  );
  const post = async (path: string) => {
    const ctx = createExecutionContext();
    const response = await databaseApi.fetch(
      new Request(`http://localhost:3310${path}`, {
        method: "POST",
        headers: {
          ...Object.fromEntries(actor.headers),
          "content-type": "application/json",
          origin: "http://localhost:3310",
        },
        body: JSON.stringify({
          configId: "organization",
          organizationId: organization.id,
          name: "forged",
          metadata: { createdBy: "someone-else" },
        }),
      }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return response.status;
  };

  for (const action of ["create", "update", "verify", "delete"]) {
    expect(await post(`/api/auth/api-key/${action}`), action).toBe(403);
  }
  for (const path of [
    "/api/auth//api-key/create",
    "/api/auth/API-KEY/create",
    "/api/auth/%61pi-key/create",
    "/api/auth/x/..%2fapi-key/create",
  ]) {
    expect(await post(path), path).toBe(404);
  }
  const keys = await env.CONTROL_DB.prepare("SELECT COUNT(*) AS n FROM apikey WHERE reference_id = ?")
    .bind(organization.id)
    .first<{ n: number }>();
  expect(keys?.n).toBe(0);
});
