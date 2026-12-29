import { createSocket } from "node:dgram";
import type { LookupAddress } from "node:dns";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { DELIVERY_HEADER, EVENT_HEADER, SIGNATURE_HEADER, signDelivery, verifyDelivery } from "@domains/audit";
import { makeNetworkLookup, makeWebhookSender, type NameLookup, noNameLookup } from "./webhook-sender";

interface Received {
  readonly path: string;
  readonly host: string;
  readonly body: string;
  readonly headers: IncomingMessage["headers"];
}

/** A receiver on this machine, which answers as the test says and keeps what it was sent. It is closed with the test. */
const receiver = (answer: (request: Received, response: ServerResponse) => void) =>
  Effect.gen(function* () {
    const received: Array<Received> = [];
    const server = createServer((request, response) => {
      const chunks: Array<Buffer> = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const got = { path: request.url ?? "", host: request.headers.host ?? "", body: Buffer.concat(chunks).toString("utf8"), headers: request.headers };
        received.push(got);
        answer(got, response);
      });
    });
    yield* Effect.acquireRelease(
      Effect.callback<void>((resume) => {
        server.listen(0, "127.0.0.1", () => resume(Effect.void));
      }),
      () =>
        Effect.callback<void>((resume) => {
          server.closeAllConnections();
          server.close(() => resume(Effect.void));
        }),
    );
    const address: AddressInfo | string | null = server.address();
    const port = address !== null && typeof address === "object" ? address.port : 0;
    return { received, port, url: `http://127.0.0.1:${port}` };
  });

const answers =
  (status: number, headers: Record<string, string> = {}) =>
  (_request: Received, response: ServerResponse) => {
    response.writeHead(status, headers);
    response.end("ok");
  };

/** Says where every name leads, and counts how often it was asked. */
const leadsTo = (...addresses: ReadonlyArray<string>) => {
  const asked: Array<string> = [];
  const lookupName: NameLookup = (host, done) => {
    asked.push(host);
    done(null, addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
    return () => undefined;
  };
  return { asked, lookupName };
};

const A = 1;
const AAAA = 28;

/** What an address is in an answer of a name server: its four bytes, or its sixteen when all eight groups are written out. */
const bytesOf = (address: string): Buffer =>
  address.includes(":")
    ? Buffer.from(address.split(":").flatMap((group) => [Number.parseInt(group, 16) >> 8, Number.parseInt(group, 16) & 0xff]))
    : Buffer.from(address.split(".").map(Number));

/**
 * A name server on this machine, closed with the test. It answers every question with those of these addresses that are
 * of the kind asked for, or says nothing at all when it is `silent`. It keeps the kinds that it was asked for.
 */
const nameServer = (addresses: ReadonlyArray<string>, silent = false) =>
  Effect.gen(function* () {
    const asked: Array<number> = [];
    const socket = createSocket("udp4");
    socket.on("message", (query, from) => {
      // The question is the name, which ends with an empty label, and two bytes each of kind and class.
      let end = 12;
      while ((query[end] ?? 0) !== 0) end += (query[end] ?? 0) + 1;
      end += 5;
      const kind = query.readUInt16BE(end - 4);
      asked.push(kind);
      if (silent) return;
      const records = addresses.filter((address) => (kind === AAAA && address.includes(":")) || (kind === A && !address.includes(":")));
      const header = Buffer.from(query.subarray(0, 12));
      // An answer, to one question, with so many records and nothing else.
      for (const [value, at] of [[0x8180, 2], [1, 4], [records.length, 6], [0, 8], [0, 10]] as const) header.writeUInt16BE(value, at);
      const answers = records.map((address) => Buffer.concat([Buffer.from([0xc0, 0x0c, 0, kind, 0, 1, 0, 0, 0, 60, 0, kind === A ? 4 : 16]), bytesOf(address)]));
      socket.send(Buffer.concat([header, query.subarray(12, end), ...answers]), from.port, from.address);
    });
    yield* Effect.acquireRelease(
      Effect.callback<void>((resume) => {
        socket.bind(0, "127.0.0.1", () => resume(Effect.void));
      }),
      () =>
        Effect.callback<void>((resume) => {
          socket.close(() => resume(Effect.void));
        }),
    );
    return { asked, server: `127.0.0.1:${socket.address().port}` };
  });

/** What a lookup says of a name. */
const ask = (lookupName: NameLookup, host: string) =>
  Effect.callback<{ readonly failure: string | undefined; readonly addresses: ReadonlyArray<LookupAddress> }>((resume) => {
    const stop = lookupName(host, (err, addresses) => resume(Effect.succeed({ failure: err === null ? undefined : "code" in err ? String(err.code) : err.message, addresses })));
    return Effect.sync(stop);
  });

const SECRET = "whsec_test";
const BODY = '{"id":"owd_1","type":"run.completed","createdAt":"2026-06-01T12:00:00.000Z","data":{"runId":"r1"}}';
const request = (url: string, at = new Date()) => ({
  url,
  body: BODY,
  headers: { "Content-Type": "application/json", [EVENT_HEADER]: "run.completed", [DELIVERY_HEADER]: "owd_1", [SIGNATURE_HEADER]: signDelivery(SECRET, BODY, at) },
});

describe("sending a delivery of an outbound webhook", () => {
  // @spec INV-DISPATCH-127
  it.live("posts the body as it was signed, so that the receiver can tell it is from here and is not an old one", () =>
    Effect.gen(function* () {
      const { received, url } = yield* receiver(answers(204));
      const now = new Date();
      expect(yield* makeWebhookSender({ allowPrivate: true }).send(request(`${url}/hooks/factorify?tenant=7`, now))).toEqual({ ok: true, status: 204 });
      const [got] = received;
      expect(got).toMatchObject({ path: "/hooks/factorify?tenant=7", body: BODY });
      expect(got?.headers).toMatchObject({ "content-type": "application/json", "x-factorify-event": "run.completed", "x-factorify-delivery": "owd_1", "content-length": String(Buffer.byteLength(BODY)) });
      const signature = got?.headers["x-factorify-signature"];
      const header = typeof signature === "string" ? signature : undefined;
      expect(verifyDelivery(SECRET, got?.body ?? "", header, now)).toBe(true);
      // Another secret, another body or a later day: refused.
      expect(verifyDelivery("whsec_other", got?.body ?? "", header, now)).toBe(false);
      expect(verifyDelivery(SECRET, `${got?.body} `, header, now)).toBe(false);
      expect(verifyDelivery(SECRET, got?.body ?? "", header, new Date(now.getTime() + 301_000))).toBe(false);
    }).pipe(Effect.scoped),
  );

  // @spec INV-DISPATCH-124
  it.live("never calls this machine or a private network, by its address or by a name that leads there", () =>
    Effect.gen(function* () {
      const { received, port, url } = yield* receiver(answers(200));
      const sender = (lookupName?: NameLookup) => makeWebhookSender({ allowPrivate: false, ...(lookupName ? { lookupName } : {}) });
      // The address was allowed when the webhook was made, and is not any more: it is looked at again at each try.
      const direct = yield* sender().send(request(`${url}/hook`));
      expect(direct).toMatchObject({ ok: false, retry: false });
      expect(direct.ok ? "" : direct.error).toContain('"127.0.0.1" leads to this machine or a private network');
      expect(yield* sender().send(request(`http://[::ffff:127.0.0.1]:${port}/hook`))).toMatchObject({ ok: false, retry: false });
      expect(yield* sender().send(request(`http://localhost:${port}/hook`))).toMatchObject({ ok: false, retry: false });
      // A name of the public kind that leads inside, alone or beside a public address.
      for (const addresses of [["127.0.0.1"], ["93.184.216.34", "127.0.0.1"], ["::1"], ["10.0.0.8"], ["169.254.0.9"], ["::ffff:127.0.0.1"], ["::ffff:0:127.0.0.1"]]) {
        const { asked, lookupName } = leadsTo(...addresses);
        const outcome = yield* sender(lookupName).send(request(`http://hooks.example.test:${port}/hook`));
        expect(outcome, addresses.join()).toMatchObject({ ok: false, retry: false });
        expect(outcome.ok ? "" : outcome.error, addresses.join()).toMatch(/^"hooks\.example\.test" leads to .+, which is this machine or a private network, where a webhook is not sent$/);
        expect(asked).toEqual(["hooks.example.test"]);
      }
      expect(received).toEqual([]);
    }).pipe(Effect.scoped),
  );

  // @spec INV-DISPATCH-124
  it.live("never calls where a cloud tells a machine about itself, though it may call its own network", () =>
    Effect.gen(function* () {
      const sender = (lookupName?: NameLookup) => makeWebhookSender({ allowPrivate: true, ...(lookupName ? { lookupName } : {}) });
      for (const address of ["169.254.169.254", "169.254.170.2", "168.63.129.16", "[fd00:ec2::254]", "[::ffff:169.254.169.254]"]) {
        const outcome = yield* sender().send(request(`http://${address}/latest/meta-data`));
        expect(outcome, address).toMatchObject({ ok: false, retry: false });
        expect(outcome.ok ? "" : outcome.error, address).toMatch(/is where a cloud tells a machine about itself, its keys among it\. A webhook is never sent there$/);
      }
      // By a name too, also beside an address that may be called.
      const { lookupName } = leadsTo("127.0.0.1", "169.254.169.254");
      expect(yield* sender(lookupName).send(request("http://metadata.example.test/computeMetadata/v1"))).toEqual({
        ok: false,
        error: '"metadata.example.test" leads to 169.254.169.254, where a cloud tells a machine about itself, its keys among it. A webhook is never sent there',
        retry: false,
      });
    }),
  );

  // @spec INV-DISPATCH-124
  it.live("asks the name servers itself for where a name leads, the addresses of IPv4 first", () =>
    Effect.gen(function* () {
      const both = yield* nameServer(["2606:2800:220:1:248:1893:25c8:1946", "93.184.216.34", "93.184.216.35"]);
      expect(yield* ask(makeNetworkLookup([both.server]), "hooks.example.test")).toEqual({
        failure: undefined,
        addresses: [
          { address: "93.184.216.34", family: 4 },
          { address: "93.184.216.35", family: 4 },
          { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
        ],
      });
      expect([...both.asked].sort((a, b) => a - b)).toEqual([A, AAAA]);
      // A name with addresses of one kind has them, and one with none has none: neither is a failure.
      const old = yield* nameServer(["93.184.216.34"]);
      expect(yield* ask(makeNetworkLookup([old.server]), "hooks.example.test")).toEqual({ failure: undefined, addresses: [{ address: "93.184.216.34", family: 4 }] });
      const empty = yield* nameServer([]);
      expect(yield* ask(makeNetworkLookup([empty.server]), "hooks.example.test")).toEqual({ failure: undefined, addresses: [] });
      // A name that the servers lead inside is refused as any other that does, and nothing is called.
      const inside = yield* nameServer(["10.0.0.5"]);
      expect(yield* makeWebhookSender({ allowPrivate: false, lookupName: makeNetworkLookup([inside.server]) }).send(request("http://hooks.example.test/hook"))).toEqual({
        ok: false,
        error: '"hooks.example.test" leads to 10.0.0.5, which is this machine or a private network, where a webhook is not sent',
        retry: false,
      });
    }).pipe(Effect.scoped),
  );

  // @spec INV-DISPATCH-125
  it.live("gives a name server up that does not answer, and stops asking it when the try is over", () =>
    Effect.gen(function* () {
      const silent = yield* nameServer([], true);
      const impatient = makeNetworkLookup([silent.server], { timeout: 100, tries: 1 });
      expect(yield* ask(impatient, "hooks.example.test")).toMatchObject({ failure: "ETIMEOUT", addresses: [] });
      // One that would be waited for much longer than a try may take: the try ends in time all the same.
      const patient = makeNetworkLookup([silent.server], { timeout: 30_000, tries: 4 });
      const sender = makeWebhookSender({ allowPrivate: false, timeoutMs: 200, lookupName: patient });
      expect(yield* sender.send(request("https://hooks.example.test/hook"))).toEqual({ ok: false, error: "The receiver did not answer within 0.2 seconds", retry: true });
      expect(yield* sender.refusalOf("https://hooks.example.test/hook")).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  // @spec INV-DISPATCH-124
  it.live("says before anything is sent that an address leads inside, and nothing against one that it cannot find out about", () =>
    Effect.gen(function* () {
      const strict = (lookupName: NameLookup) => makeWebhookSender({ allowPrivate: false, lookupName });
      expect(yield* strict(leadsTo("93.184.216.34").lookupName).refusalOf("https://hooks.example.test/hook")).toBeUndefined();
      expect(yield* strict(leadsTo("93.184.216.34", "192.168.1.9").lookupName).refusalOf("https://hooks.example.test/hook")).toBe(
        '"hooks.example.test" leads to 192.168.1.9, which is this machine or a private network, where a webhook is not sent',
      );
      expect(yield* strict(noNameLookup).refusalOf("http://127.0.0.1:9/hook")).toContain('"127.0.0.1" leads to this machine or a private network');
      // A name that nobody knows at the moment may be known when there is something to send.
      expect(yield* strict(noNameLookup).refusalOf("https://hooks.example.test/hook")).toBeUndefined();
      expect(yield* strict(leadsTo().lookupName).refusalOf("https://hooks.example.test/hook")).toBeUndefined();
      const beside = makeWebhookSender({ allowPrivate: true, lookupName: leadsTo("127.0.0.1").lookupName });
      expect(yield* beside.refusalOf("http://hooks.example.test:9/hook")).toBeUndefined();
      expect(yield* makeWebhookSender({ allowPrivate: true, lookupName: leadsTo("169.254.169.254").lookupName }).refusalOf("http://hooks.example.test/hook")).toContain("A webhook is never sent there");
    }),
  );

  // @spec INV-DISPATCH-124
  it.live("calls the address that it checked, without asking for the name a second time", () =>
    Effect.gen(function* () {
      const { received, port } = yield* receiver(answers(200));
      // No such name is known to this machine: only the address that the lookup gave can have been called.
      const { asked, lookupName } = leadsTo("127.0.0.1");
      const sender = makeWebhookSender({ allowPrivate: true, lookupName });
      expect(yield* sender.send(request(`http://hooks.example.test:${port}/hook`))).toEqual({ ok: true, status: 200 });
      expect(asked).toEqual(["hooks.example.test"]);
      expect(received.map(({ host, path }) => [host, path])).toEqual([[`hooks.example.test:${port}`, "/hook"]]);
    }).pipe(Effect.scoped),
  );

  // @spec INV-DISPATCH-124
  it.live("does not follow a redirect, which would lead where nobody looked", () =>
    Effect.gen(function* () {
      const inside = yield* receiver(answers(200));
      const { received, url } = yield* receiver(answers(302, { Location: `${inside.url}/secret` }));
      const outcome = yield* makeWebhookSender({ allowPrivate: true }).send(request(`${url}/hook`));
      expect(outcome).toMatchObject({ ok: false, status: 302, retry: false });
      expect(outcome.ok ? "" : outcome.error).toBe("The receiver answered 302, a redirect, which is not followed. Give the address that it leads to");
      expect(received.map(({ path }) => path)).toEqual(["/hook"]);
      expect(inside.received).toEqual([]);
    }).pipe(Effect.scoped),
  );

  // @spec INV-DISPATCH-125
  it.live("gives a receiver up that does not answer in time, and one that answers without end", () =>
    Effect.gen(function* () {
      const silent = yield* receiver(() => undefined);
      const endless = yield* receiver((_request, response) => {
        response.writeHead(200);
        response.write("still here");
      });
      const sender = makeWebhookSender({ allowPrivate: true, timeoutMs: 200 });
      for (const { url } of [silent, endless]) {
        expect(yield* sender.send(request(`${url}/hook`))).toEqual({ ok: false, error: "The receiver did not answer within 0.2 seconds", retry: true });
      }
    }).pipe(Effect.scoped),
  );

  it.live("reads no more of an answer than a little, however much there is", () =>
    Effect.gen(function* () {
      const { url } = yield* receiver((_request, response) => {
        response.writeHead(200);
        // More than is read, and never ended: the status is known, and that is all that is asked.
        response.write(Buffer.alloc(200 * 1024, "x"));
      });
      expect(yield* makeWebhookSender({ allowPrivate: true, timeoutMs: 5000 }).send(request(`${url}/hook`))).toEqual({ ok: true, status: 200 });
    }).pipe(Effect.scoped),
  );

  it.live("says whether another try could go better, by what the receiver answered", () =>
    Effect.gen(function* () {
      const { url } = yield* receiver((got, response) => answers(Number(got.path.slice(1)))(got, response));
      const sender = makeWebhookSender({ allowPrivate: true });
      const tried: Array<readonly [number, boolean, boolean]> = [];
      for (const status of [200, 201, 299, 301, 400, 401, 404, 408, 410, 425, 429, 500, 502, 503]) {
        const outcome = yield* sender.send(request(`${url}/${status}`));
        tried.push([outcome.status ?? 0, outcome.ok, outcome.ok ? false : outcome.retry]);
      }
      expect(tried).toEqual([
        [200, true, false],
        [201, true, false],
        [299, true, false],
        [301, false, false],
        [400, false, false],
        [401, false, false],
        [404, false, false],
        [408, false, true],
        [410, false, false],
        [425, false, true],
        [429, false, true],
        [500, false, true],
        [502, false, true],
        [503, false, true],
      ]);
    }).pipe(Effect.scoped),
  );

  it.live("says that nobody listens, that a name is unknown and that an address is none, without ever failing", () =>
    Effect.gen(function* () {
      const gone = yield* Effect.scoped(receiver(answers(200)));
      const sender = makeWebhookSender({ allowPrivate: true });
      expect(yield* sender.send(request(`${gone.url}/hook`))).toEqual({ ok: false, error: "The receiver could not be reached (ECONNREFUSED)", retry: true });
      expect(yield* makeWebhookSender({ allowPrivate: false, lookupName: noNameLookup }).send(request("https://hooks.example.test/hook"))).toEqual({
        ok: false,
        error: 'The name "hooks.example.test" could not be looked up (ENOTFOUND)',
        retry: true,
      });
      expect(yield* makeWebhookSender({ allowPrivate: false, lookupName: leadsTo().lookupName }).send(request("https://hooks.example.test/hook"))).toMatchObject({ ok: false, retry: true });
      expect(yield* sender.send(request("not an address"))).toMatchObject({ ok: false, retry: false });
      expect(yield* sender.send(request("ftp://example.com/hook"))).toMatchObject({ ok: false, retry: false });
    }),
  );
});
