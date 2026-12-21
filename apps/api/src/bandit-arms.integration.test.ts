import { assert, expect, it } from "vitest";
import { Schema } from "effect";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "@tx-agent-kit/runtime/testing";
import { run, type JsonObject } from "@tx-agent-kit/runtime";
import { createTenantScenario } from "@tx-agent-kit/application/testing";
import {
  BanditArmsListQuery,
  BanditArmsPageSchema,
  BanditArmsRow,
} from "@tx-agent-kit/application/api";
import { databaseApi } from "./index";

it("bandit-arms: HTTP CRUD forwards typed filters and scope-bound cursor pages", async () => {
  const fixture = await run(
    createTenantScenario(env, { email: crypto.randomUUID() + "@example.test" }),
  );
  const path =
    "/api/organizations/" +
    fixture.organization.id +
    
    "/bandit-arms";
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
    expect((await call("POST", "", {"factoryId":"example","slug":"example","name":"example","status":"example","armVectorJson":"example","trials":1,"successes":1,"rewardSumMilli":1,"rewardSqSumMilli":1,"totalCostMillicents":1,"externalMetricsJson":"example"})).status).toBe(200);
  }

  const query =
    "?" +
    BanditArmsListQuery.toSearchParams({
      limit: 1,
      sortBy: "id",
      sortOrder: "asc",
      filters: {"factoryId":{"eq":"example"},"slug":{"eq":"example"},"name":{"eq":"example"},"status":{"eq":"example"},"armVectorJson":{"eq":"example"},"trials":{"eq":1},"successes":{"eq":1},"rewardSumMilli":{"eq":1},"rewardSqSumMilli":{"eq":1},"totalCostMillicents":{"eq":1},"externalMetricsJson":{"eq":"example"}},
    }).toString();

  const response = await call("GET", query);
  expect(response.status).toBe(200);
  const page = Schema.decodeUnknownSync(BanditArmsPageSchema)(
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
  const next = Schema.decodeUnknownSync(BanditArmsPageSchema)(
    await nextResponse.json(),
  );
  expect(next.items[0].id).not.toBe(page.items[0].id);

  expect((await call("GET", "?limit=101")).status).toBe(400);
  expect((await call("GET", query + "&cursor=invalid")).status).toBe(400);

  const one = await call("GET", "/" + page.items[0].id);
  expect(one.status).toBe(200);
  expect(Schema.decodeUnknownSync(BanditArmsRow)(await one.json()).id).toBe(
    page.items[0].id,
  );
});
