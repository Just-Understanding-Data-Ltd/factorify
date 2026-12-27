import { get } from "node:http";
import { networkInterfaces } from "node:os";
import { describe, expect, it, vi } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Schema, Scope } from "effect";
import { TestClock } from "effect/testing";
import type { TurnTool } from "./contract";
import { HangLimit } from "./hang-watch";
import { serveTools, TOOLS_TOKEN, TOOLS_URL, type ToolServer, withTools } from "./tool-server";

const echo: TurnTool = {
  name: "echo",
  description: "Says it back",
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  call: (input) => Effect.succeed({ text: JSON.stringify(input), isError: false }),
};
const broken: TurnTool = { ...echo, name: "broken", call: () => Effect.succeed({ text: "No such page", isError: true }) };

const urlOf = ({ url }: ToolServer) => url;
const tokenOf = ({ token }: ToolServer) => token;
const post = (server: ToolServer, body: Schema.JsonObject, headers: Readonly<Record<string, string>> = {}) =>
  fetch(urlOf(server), {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${tokenOf(server)}`, ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", ...body }),
  });
const INITIALIZE = { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } };

/** All that an answer says, each piece handed on as it comes. */
const read = async ({ body }: Response, onText: (text: string) => void = () => undefined): Promise<string> => {
  const pieces = body?.pipeThrough(new TextDecoderStream()).getReader();
  let said = "";
  for (let piece = await pieces?.read(); piece?.value !== undefined; piece = await pieces?.read()) {
    said += piece.value;
    onText(piece.value);
  }
  return said;
};

/** A client that has shaken hands. */
const connect = (server: ToolServer) => Effect.gen(function* () {
  const hello = yield* Effect.promise(() => post(server, INITIALIZE));
  expect(hello.status).toBe(200);
  yield* Effect.promise(() => hello.text());
  const session = { "mcp-session-id": hello.headers.get("mcp-session-id") ?? "", "mcp-protocol-version": "2025-06-18" };
  yield* Effect.promise(() => post(server, { method: "notifications/initialized" }, session));
  let id = 1;
  return (method: string, params: Schema.JsonObject = {}, onText?: (text: string) => void) =>
    Effect.promise(async () => read(await post(server, { id: (id += 1), method, params }, session), onText));
});

describe("the tools of a turn", () => {
  // @spec INV-DISPATCH-116
  it.live("keep the agent from counting as hung while one of them is at work", () => Effect.gen(function* () {
    const begun = yield* Deferred.make<void>();
    const done = yield* Deferred.make<void>();
    const slow: TurnTool = { ...echo, name: "slow", call: () => Effect.andThen(Deferred.succeed(begun, undefined), Deferred.await(done)).pipe(Effect.as({ text: "Drawn", isError: false })) };
    yield* withTools("Agent", [slow], (server) => Effect.gen(function* () {
      if (server === undefined) return;
      const { isWaiting } = yield* HangLimit;
      const ask = yield* connect(server);
      yield* ask("tools/list");
      expect(isWaiting?.()).toBe(false);
      const asked = yield* Effect.forkChild(ask("tools/call", { name: "slow", arguments: { text: "" } }));
      yield* Deferred.await(begun);
      expect(isWaiting?.()).toBe(true);
      yield* Deferred.succeed(done, undefined);
      expect(yield* Fiber.join(asked)).toContain("Drawn");
      expect(isWaiting?.()).toBe(false);
    }));
  }));

  it.live("are listed and answer, and one that fails tells the agent why", () => Effect.gen(function* () {
    const server = yield* serveTools([echo, broken]);
    const ask = yield* connect(server);
    expect(server.wasAsked()).toBe(false);
    const listed = yield* ask("tools/list");
    expect(listed).toContain('"required":["text"]');
    expect(listed).toContain('"name":"broken"');
    expect(server.wasAsked()).toBe(true);
    const said = yield* ask("tools/call", { name: "echo", arguments: { text: "hi" } });
    expect(said).toContain(String.raw`{\"text\":\"hi\"}`);
    expect(said).toContain('"isError":false');
    expect(yield* ask("tools/call", { name: "broken", arguments: {} })).toMatch(/No such page.*"isError":true|"isError":true.*No such page/);
    expect(yield* ask("tools/call", { name: "other", arguments: {} })).toContain('"error"');
  }));

  // @spec INV-WF-057
  it.live("answer nobody without the turn's token, from a web page, or under another name", () => Effect.gen(function* () {
    const server = yield* serveTools([echo]);
    const { port } = new URL(urlOf(server));
    const refused = (headers: Readonly<Record<string, string>>) => Effect.map(Effect.promise(() => post(server, INITIALIZE, headers)), ({ status }) => status);
    expect(yield* refused({ authorization: "" })).toBe(401);
    expect(yield* refused({ authorization: "Bearer nope" })).toBe(401);
    expect(yield* refused({ origin: "https://example.com" })).toBe(403);
    expect(yield* refused({ origin: `http://127.0.0.1:${port}` })).toBe(403);
    // fetch does not let its caller name another host.
    const status = yield* Effect.callback<number | undefined>((resume) => {
      get({ host: "127.0.0.1", port, path: "/mcp", headers: { host: "example.com", authorization: `Bearer ${tokenOf(server)}` } }, (answer) => resume(Effect.succeed(answer.resume().statusCode)));
    });
    expect(status).toBe(403);
  }));

  it.live("are on this machine only, each turn at its own address with its own token", () => Effect.gen(function* () {
    const first = yield* serveTools([echo]);
    const second = yield* serveTools([echo]);
    expect(new URL(urlOf(first)).hostname).toBe("127.0.0.1");
    expect(urlOf(first)).not.toBe(urlOf(second));
    expect(tokenOf(first)).not.toBe(tokenOf(second));
    expect((yield* Effect.promise(() => post(second, INITIALIZE, { authorization: `Bearer ${tokenOf(first)}` }))).status).toBe(401);
    const outside = Object.values(networkInterfaces()).flat().find((each) => each?.family === "IPv4" && !each.internal);
    if (outside) yield* Effect.promise(() => expect(fetch(urlOf(first).replace("127.0.0.1", outside.address))).rejects.toThrow("fetch failed"));
  }));

  it.live("are reached past any proxy, which would be given the token", () => Effect.gen(function* () {
    const { within, url, token } = yield* serveTools([echo]);
    expect(within({})).toEqual({ NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1", [TOOLS_URL]: url, [TOOLS_TOKEN]: token });
    expect(within({ NO_PROXY: "example.com", HTTP_PROXY: "http://proxy" })).toMatchObject({ NO_PROXY: "example.com,127.0.0.1", no_proxy: "example.com,127.0.0.1" });
  }));

  it.live("take no call that is far too long", () => Effect.gen(function* () {
    const server = yield* serveTools([echo]);
    const answerTo = (length: number) => Effect.promise(() => post(server, { ...INITIALIZE, extra: "x".repeat(length) }).then((answer) => answer.text(), () => "cut off"));
    expect(yield* answerTo(1024)).toContain('"result"');
    expect(yield* answerTo(5 * 1024 * 1024)).not.toContain('"result"');
  }));

  // Some agents give up on a call after a few minutes without a word: Kiro after five.
  it.effect("are heard of while they take their time, by an agent that asks to", () => Effect.gen(function* () {
    const begun = yield* Deferred.make<void>();
    const ended = yield* Deferred.make<void>();
    const answer = { text: "At last", isError: false };
    const slow: TurnTool = { ...echo, name: "slow", call: () => Deferred.succeed(begun, undefined).pipe(Effect.andThen(Deferred.await(ended)), Effect.as(answer)) };
    const server = yield* serveTools([slow]);
    const ask = yield* connect(server);
    const heard = { asking: "", silent: "" };
    const calls = yield* Effect.forkChild(
      Effect.all([
        ask("tools/call", { name: "slow", arguments: {}, _meta: { progressToken: "call-7" } }, (said) => (heard.asking += said)),
        ask("tools/call", { name: "slow", arguments: {} }, (said) => (heard.silent += said)),
      ], { concurrency: "unbounded" }),
    );
    yield* Deferred.await(begun);
    const beats = () => [...heard.asking.matchAll(/"progress":(\d+)/g)].map(([, beat]) => Number(beat));
    while (beats().length < 3) yield* TestClock.adjust("1 minute").pipe(Effect.andThen(TestClock.withLive(Effect.sleep(5))));
    expect(heard.asking).toContain('"progressToken":"call-7"');
    expect(heard.asking).not.toContain(answer.text);
    yield* Deferred.succeed(ended, undefined);
    yield* Fiber.join(calls);
    expect(beats()).toEqual(beats().map((_, place) => place + 1));
    expect(heard.asking).toContain(answer.text);
    expect(heard.silent).toContain(answer.text);
    expect(heard.silent).not.toContain("notifications/progress");
  }));

  // @spec INV-WF-057
  it.live("are gone when the turn ends, with the calls under way", () => Effect.gen(function* () {
    const stopped = vi.fn<() => void>();
    const begun = Deferred.makeUnsafe<void>();
    const slow: TurnTool = {
      ...echo,
      name: "slow",
      call: () => Deferred.succeed(begun, undefined).pipe(Effect.andThen(Effect.never), Effect.onInterrupt(() => Effect.sync(stopped))),
    };
    const scope = Scope.makeUnsafe();
    const server = yield* Effect.provideService(serveTools([slow]), Scope.Scope, scope);
    const ask = yield* connect(server);
    const calling = yield* Effect.forkChild(Effect.exit(ask("tools/call", { name: "slow", arguments: {} })));
    yield* Deferred.await(begun);
    const before = Date.now();
    yield* Scope.close(scope, Exit.void);
    expect(Date.now() - before).toBeLessThan(2_000);
    expect(stopped).toHaveBeenCalledOnce();
    yield* Fiber.join(calling);
    yield* Effect.promise(() => expect(post(server, INITIALIZE)).rejects.toThrow("fetch failed"));
  }));
});
