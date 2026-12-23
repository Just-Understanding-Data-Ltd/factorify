/** What a person is told when what answers is not the control plane they expect. */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { run } from "@factorify/testing/testing";
import { Effect, Schema } from "effect";
import { expect, it } from "vitest";
import { makeControlPlane } from "./control-plane";

const answering = (answer: () => Promise<Response>) => makeControlPlane({ baseUrl: "http://plane.example/", workerToken: "", operatorToken: "", fetch: answer });
const Health = Schema.Struct({ version: Schema.String });
const NOT_OURS = "What answers at http://plane.example is not a control plane of this version. Is the address right, and is it up to date?";

it.each<[string, () => Promise<Response>, string, string | undefined]>([
  ["nothing", () => Promise.reject(new Error("fetch failed")), "No control plane answers at http://plane.example (fetch failed). Start it, or say where it is with FACTORIFY_URL.", "transport"],
  ["a proxy in front of nothing", async () => new Response("<h1>Bad gateway</h1>", { status: 502 }), "No control plane answers at http://plane.example (HTTP 502). Start it, or say where it is with FACTORIFY_URL.", "transport"],
  ["another site", async () => new Response("<h1>Hello</h1>"), NOT_OURS, undefined],
  ["another service", async () => Response.json({ hello: true }), NOT_OURS, undefined],
  ["another service without this path", async () => new Response("Not found", { status: 404 }), NOT_OURS, undefined],
  ["an older control plane", async () => Response.json({ error: "Not found", path: "/health" }, { status: 404 }), "The control plane at http://plane.example is older than this command. Update it: pnpm factorify update", undefined],
  [
    "one that wants a token",
    async () => Response.json({ error: "Missing or invalid operator token", code: "unauthorized" }, { status: 401 }),
    "Missing or invalid operator token. Set FACTORIFY_OPERATOR_TOKEN to the token that the control plane was started with.",
    "unauthorized",
  ],
  ["one that refuses", async () => Response.json({ error: "Run not found", code: "not_found" }, { status: 404 }), "Run not found.", "not_found"],
])("says so when what answers is %s", async (_, answer, message, code) => {
  const failure = await run(Effect.flip(answering(answer).askAs(cp.admin.checkHealth, {}, Health)));
  expect({ message: failure.message, code: failure.code }).toEqual({ message, code });
  const declared = await run(Effect.flip(answering(answer).ask(cp.runs.listWaitingReviews, {})));
  expect({ message: declared.message, code: declared.code }).toEqual({ message, code });
});

it("tells apart live events that will be back from those it may not have", async () => {
  const why = (status: number) => run(Effect.flip(answering(async () => new Response("no", { status })).liveEvents).pipe(Effect.map(({ message, code }) => ({ message, code }))));
  expect(await why(503)).toEqual({ message: "No control plane answers at http://plane.example (HTTP 503). Start it, or say where it is with FACTORIFY_URL.", code: "transport" });
  expect(await why(403)).toEqual({ message: "http://plane.example does not let its events be followed (HTTP 403).", code: undefined });
});
