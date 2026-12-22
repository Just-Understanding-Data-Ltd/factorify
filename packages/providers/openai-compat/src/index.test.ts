import { createServer, type ServerResponse } from "node:http";
import { ANSWER, describeProvider, failureOf, type Scene, SOMETHING_BROKE, type StandIn, tryTurn } from "@tx-agent-kit/provider-testing";
import { Effect, Fiber } from "effect";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { openAiCompatProvider } from "./index";

const data = (...parts: ReadonlyArray<object>) => parts.map((part) => `data: ${JSON.stringify(part)}\n\n`).join("");
const said = (content: string) => ({ choices: [{ delta: { content } }] });
const ended = (reason: string) => ({ choices: [{ delta: { content: "" }, finish_reason: reason }] });
const DONE = "data: [DONE]\n\n";
const USAGE = { choices: [], usage: { total_tokens: 42 } };

const refuse = (response: ServerResponse, status: number, message: string) => {
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: { message } }));
};
const SCENES: Readonly<Record<Scene, (response: ServerResponse) => void>> = {
  answers: (response) => {
    const text = data(said("Hello "), said("there"), USAGE) + DONE;
    // Pieces of a stream end anywhere, also in the middle of a word.
    response.write(text.slice(0, 40));
    setTimeout(() => response.end(text.slice(40)), 20);
  },
  "answers among garbage": (response) => response.end(`: ping\n\nevent: x\ndata: {"choices"\n\ndata: 7\n\n${data(said("Hello "))}\u0000\n${data(said("there"), ended("stop"))}`),
  fails: (response) => refuse(response, 500, SOMETHING_BROKE),
  "is rate limited": (response) => refuse(response, 429, "slow down"),
  "is signed out": (response) => refuse(response, 401, "Incorrect API key provided"),
  "says nothing": (response) => response.end(DONE),
  hangs: (response) => response.write(data(said("Hello "))),
};

const listModels = (response: ServerResponse) => {
  response.end(
    JSON.stringify({
      data: [
        { id: "vendor/a", name: "A", supported_parameters: ["reasoning"], reasoning: { supported_efforts: ["low", "high"], default_effort: "high" } },
        { id: "vendor/b", name: "B", supported_parameters: ["reasoning"], reasoning: { supported_efforts: ["none", "max"] } },
      ],
    }),
  );
};

/** A server on this machine in the place of the service. */
const serve = async (respond: (response: ServerResponse) => void, models: (response: ServerResponse) => void = listModels): Promise<StandIn> => {
  let seen = "";
  let starts = 0;
  const open = new Set<ServerResponse>();
  const server = createServer((request, response) => {
    open.add(response);
    response.on("close", () => open.delete(response));
    starts += 1;
    seen += `${request.url} ${JSON.stringify(request.headers)}\n`;
    request.on("data", (text) => (seen += String(text)));
    request.on("end", () => (request.url === "/v1/models" ? models(response) : respond(response)));
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { setup: { baseUrl: `http://127.0.0.1:${port}/v1/` }, seen: () => seen, starts: () => starts, isRunning: () => open.size > 0 };
};

describeProvider(openAiCompatProvider, (scene) => serve(SCENES[scene]), (_id, value) => `"reasoning_effort":"${String(value)}"`);

describe("an OpenAI-compatible service", () => {
  // Its turns used to run pi with the key and without the address, so a key meant for one
  // service could reach another.
  it("is asked at its own address with its key", async () => {
    const trial = await tryTurn(openAiCompatProvider, () => serve(SCENES.answers), "answers", { setup: { apiKey: "user-key" }, model: "llama" });
    expect(await trial.run()).toMatchObject({ success: { text: ANSWER, usage: { usedTokens: 42 } } });
    expect(trial.seen()).toMatch(/^\/v1\/chat\/completions /);
    expect(trial.seen()).toContain('"authorization":"Bearer user-key"');
    expect(trial.seen()).toContain('"model":"llama"');
  });

  it("needs no key, sends none when there is none, and must have one or an address", async () => {
    const trial = await tryTurn(openAiCompatProvider, () => serve(SCENES.answers), "answers");
    await trial.run();
    expect(trial.seen()).not.toContain('"authorization"');
    expect(openAiCompatProvider.missingSetup({})).toBeDefined();
    expect(openAiCompatProvider.missingSetup({ apiKey: "k" })).toBeUndefined();
  });

  it("reports an error in the stream and a service that cannot be reached", async () => {
    const overloaded = (response: ServerResponse) => response.end(data({ error: { message: "overloaded" } }));
    const inStream = await tryTurn(openAiCompatProvider, () => serve(overloaded), "fails");
    expect(await inStream.run()).toMatchObject({ failure: { reason: "rate_limited" } });
    const unreachable = await tryTurn(openAiCompatProvider, () => serve(SCENES.answers), "answers", { setup: { baseUrl: "http://127.0.0.1:2" } });
    const failure = failureOf(await unreachable.run());
    expect(failure).toMatchObject({ reason: "failed", retryable: true });
    // The code says why: the runtime's own words are only "fetch failed".
    expect(failure.message).toMatch(/^Request failed: .*ECONNREFUSED/);
  });

  it("reports what the service says it charged", async () => {
    const charged = { ...ended("length"), usage: { total_tokens: 42, cost: 0.02 } };
    const answers = (last: object) => (response: ServerResponse) => response.end(data(said(ANSWER), ended("stop"), last) + DONE);
    const whole = await tryTurn(openAiCompatProvider, () => serve(answers({ choices: [], usage: charged.usage })), "answers");
    expect(await whole.run()).toMatchObject({ success: { text: ANSWER, costMillicents: 2_000 } });
    const short = await tryTurn(openAiCompatProvider, () => serve(answers(charged)), "answers");
    expect(await short.run()).toMatchObject({ failure: { costMillicents: 2_000 } });
  });

  it("does not take part of an answer for the whole of it", async () => {
    const endOf = async (text: string) => (await tryTurn(openAiCompatProvider, () => serve((response) => response.end(text)), "answers")).run();
    expect(await endOf(data(said(ANSWER), ended("length")) + DONE)).toMatchObject({ failure: { reason: "failed", retryable: false, said: ANSWER } });
    expect(await endOf(data(said(ANSWER), ended("content_filter")) + DONE)).toMatchObject({ failure: { reason: "refused", said: ANSWER } });
    expect(await endOf(data(said(ANSWER)))).toMatchObject({ failure: { reason: "failed", retryable: true, said: ANSWER } });
    expect(await endOf(data(said(ANSWER)) + DONE)).toMatchObject({ success: { text: ANSWER } });
  });

  it("never tells the key in an error", async () => {
    const messageWith = async (apiKey: string) => {
      const echo = (response: ServerResponse) => refuse(response, 401, `No such key: ${apiKey}`);
      return failureOf(await (await tryTurn(openAiCompatProvider, () => serve(echo), "answers", { setup: { apiKey } })).run()).message;
    };
    expect(await messageWith("user-key")).toBe("HTTP 401: No such key: [key]");
    // No header can hold this one, and the runtime's error repeats it.
    expect(await messageWith("user\nkey")).not.toMatch(/user\s*key/);
  });

  it("reads what a service says of its models, and says nothing where it does not", async () => {
    const data = [
      { id: "openai-style", object: "model" },
      { id: "every", supported_parameters: ["reasoning"], reasoning: { supported_efforts: null, mandatory: true } },
      { id: "no-choice", supported_parameters: ["reasoning"], reasoning: {} },
      { id: "no-reasoning", supported_parameters: ["temperature"] },
    ];
    const trial = await tryTurn(openAiCompatProvider, () => serve(SCENES.answers, (response) => response.end(JSON.stringify({ data }))), "answers");
    const models = await Effect.runPromise(openAiCompatProvider.models(trial.instance));
    const levels = models.map(({ options }) => options?.flatMap((option) => (option.type === "select" ? option.options.map(({ id }) => id) : [])));
    expect(levels).toEqual([undefined, ["minimal", "low", "medium", "high", "xhigh", "max"], [], []]);
  });

  it("still runs a turn with a level when the service lists no models", async () => {
    const trial = await tryTurn(openAiCompatProvider, () => serve(SCENES.answers, (response) => refuse(response, 404, "no such path")), "answers", { reasoning: "low" });
    expect(await trial.run()).toMatchObject({ _tag: "Success" });
    expect(trial.seen()).toContain('"reasoning_effort":"low"');
  });

  it("lets go of a service that has not begun to answer when its turn is stopped", async () => {
    const trial = await tryTurn(openAiCompatProvider, () => serve(() => undefined), "hangs");
    const running = Effect.runFork(trial.turn);
    await vi.waitFor(() => expect(trial.isRunning()).toBe(true), { timeout: 5_000 });
    await Effect.runPromise(Fiber.interrupt(running));
    await vi.waitFor(() => expect(trial.isRunning()).toBe(false), { timeout: 500 });
  });

  // A redirect could carry the conversation and its key to another host.
  it("follows no redirect", async () => {
    const elsewhere = await serve(SCENES.answers);
    const redirect = (response: ServerResponse) => response.writeHead(307, { location: `${elsewhere.setup.baseUrl}chat/completions` }).end();
    const trial = await tryTurn(openAiCompatProvider, () => serve(redirect), "answers");
    expect(await trial.run()).toMatchObject({ _tag: "Failure" });
    expect(elsewhere.seen()).toBe("");
  });
});
