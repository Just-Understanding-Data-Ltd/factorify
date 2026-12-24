/** What a person is told when what answers is not the control plane they expect. */
import { expect, it } from "@effect/vitest";
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { run } from "@factorify/testing/testing";
import { Effect } from "effect";
import { makeControlPlane } from "./control-plane";

const answering = (answer: () => Promise<Response>) => makeControlPlane({ baseUrl: "http://plane.example/", workerToken: "", operatorToken: "", fetch: answer });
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
  const failure = await run(Effect.flip(answering(answer).ask(cp.runs.listWaitingReviews, {})));
  expect({ message: failure.message, code: failure.code }).toEqual({ message, code });
});

it.effect("tells apart live events that will be back from those it may not have", () => Effect.gen(function* () {
  const why = (status: number) => Effect.flip(answering(async () => new Response("no", { status })).liveEvents).pipe(Effect.map(({ message, code }) => ({ message, code })));
  expect(yield* why(503)).toEqual({ message: "No control plane answers at http://plane.example (HTTP 503). Start it, or say where it is with FACTORIFY_URL.", code: "transport" });
  expect(yield* why(403)).toEqual({ message: "http://plane.example does not let its events be followed (HTTP 403).", code: undefined });
}));
