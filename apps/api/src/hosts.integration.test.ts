import { assert, expect, it } from "vitest";
import { Schema } from "effect";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "@tx-agent-kit/runtime/testing";
import { run, type JsonObject } from "@tx-agent-kit/runtime";
import { createTenantScenario } from "@tx-agent-kit/application/testing";
import {
  HostsListQuery,
  HostsPageSchema,
  HostsRow,
} from "@tx-agent-kit/application/api";
import { databaseApi } from "./index";

it("hosts: HTTP CRUD forwards typed filters and scope-bound cursor pages", async () => {
  const fixture = await run(
    createTenantScenario(env, { email: crypto.randomUUID() + "@example.test" }),
  );
  const path =
    "/api/organizations/" +
    fixture.organization.id +
    
    "/hosts";
  const call = async (method: string, suffix = "", body?: JsonObject) => {
    const ctx = createExecutionContext();
    const response = await databaseApi.fetch(
      new Request("http://localhost:3310" + path + suffix, {
        method,
        headers: {
          ...Object.fromEntries(fixture.actor.headers),
          "content-type": "application/json",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return response;
  };

  for (let index = 0; index < 3; index++) {
    expect((await call("POST", "", {"slug":"example","name":"example","sshTarget":"example","status":"example","capabilitiesJson":"example","gpuCores":1,"ramGb":1,"diskFreeGb":1,"maxHeavySlots":1,"maxRenderSlots":1,"currentCwnd":1,"lastHeartbeatAt":"example"})).status).toBe(200);
  }

  const query =
    "?" +
    HostsListQuery.toSearchParams({
      limit: 1,
      sortBy: "id",
      sortOrder: "asc",
      filters: {"slug":{"eq":"example"},"name":{"eq":"example"},"sshTarget":{"eq":"example"},"status":{"eq":"example"},"capabilitiesJson":{"eq":"example"},"gpuCores":{"eq":1},"ramGb":{"eq":1},"diskFreeGb":{"eq":1},"maxHeavySlots":{"eq":1},"maxRenderSlots":{"eq":1},"currentCwnd":{"eq":1},"lastHeartbeatAt":{"eq":"example"}},
    }).toString();

  const response = await call("GET", query);
  expect(response.status).toBe(200);
  const page = Schema.decodeUnknownSync(HostsPageSchema)(
    await response.json(),
  );
  expect(page.items).toHaveLength(1);
  expect(page.hasMore).toBe(true);
  const cursor = page.nextCursor;
  assert(cursor !== null, "a full first page carries a next cursor");

  const nextResponse = await call(
    "GET",
    query + "&cursor=" + encodeURIComponent(cursor),
  );
  expect(nextResponse.status).toBe(200);
  const next = Schema.decodeUnknownSync(HostsPageSchema)(
    await nextResponse.json(),
  );
  expect(next.items[0].id).not.toBe(page.items[0].id);

  expect((await call("GET", "?limit=101")).status).toBe(400);
  expect((await call("GET", query + "&cursor=invalid")).status).toBe(400);

  const one = await call("GET", "/" + page.items[0].id);
  expect(one.status).toBe(200);
  expect(Schema.decodeUnknownSync(HostsRow)(await one.json()).id).toBe(
    page.items[0].id,
  );
});
