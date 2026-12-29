/**
 * Sends one delivery of an outbound webhook, and says how that went. The address is checked again here, as late as can
 * be: every address that the receiver's name leads to has to be one of the public internet, and the call goes to the
 * address that was checked, so that a name which answers differently the second time gains nothing (INV-DISPATCH-124).
 * A redirect is not followed, since it would lead where nobody looked. Nothing of the receiver's answer is kept but its
 * status, and a receiver that does not answer is given up after ten seconds.
 *
 * A name is asked for over the network by this process itself, not through the system's resolver: that one takes a
 * thread of the few that reading files and other lookups share, for as long as a name server likes to keep silent, and
 * a hundred webhooks with such a name would leave none. Only a control plane that may call its own network asks the
 * system, which alone knows the names of the machine and of its network.
 */
import { type LookupAddress, lookup, Resolver } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { Effect } from "effect";
import { type DeliveryOutcome, isMetadataAddress, isPublicAddress, metadataRefusal, readWebhookAddress, type WebhookTarget } from "@domains/audit";

export interface WebhookRequest {
  readonly url: string;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface WebhookSender {
  /** Never fails: what went wrong is in the outcome. */
  readonly send: (request: WebhookRequest) => Effect.Effect<DeliveryOutcome>;
  /**
   * Why nothing would be sent to this address whatever the receiver does, or undefined: for whoever sets a webhook up,
   * to be told now and not by the first delivery. A name that cannot be looked up at the moment is no such reason.
   */
  readonly refusalOf: (url: string) => Effect.Effect<string | undefined>;
}

/** How long one try may take, from asking for the name to the end of the answer. */
export const WEBHOOK_TIMEOUT_MS = 10_000;
/** How much of an answer is read before the connection is closed. Nothing of it is kept. */
const ANSWER_MAX_BYTES = 64 * 1024;

/** Why a try failed, and whether another could go better. */
interface Failed {
  readonly error: string;
  readonly retry: boolean;
  readonly status?: number;
}

const failed = (error: string, retry: boolean, status?: number): Failed => ({ error, retry, ...(status === undefined ? {} : { status }) });

/** What went wrong on the network, by its name: `ECONNREFUSED`, `ENOTFOUND` and the like. */
const networkFailure = (err: Error): string => ("code" in err && typeof err.code === "string" ? err.code : err.name);

/**
 * Asks for every address that a name leads to, those of IPv4 first, and answers how to stop asking. A test gives its
 * own, to say where a name leads.
 */
export type NameLookup = (host: string, done: (err: Error | null, addresses: ReadonlyArray<LookupAddress>) => void) => () => void;

/** As the system finds names: with its own file of names and those of the network around it. Cannot be stopped. */
export const systemLookup: NameLookup = (host, done) => {
  lookup(host, { all: true, order: "ipv4first" }, done);
  return () => undefined;
};

/** Knows no name, and asks nobody: for tests, which call nothing beyond their own machine. */
export const noNameLookup: NameLookup = (host, done) => {
  const unknown: NodeJS.ErrnoException = new Error(`getaddrinfo ENOTFOUND ${host}`);
  unknown.code = "ENOTFOUND";
  done(unknown, []);
  return () => undefined;
};

/** How long one name server is waited for, and how often it is asked. Together well within the time of a try. */
const NAME_SERVER = { timeout: 2500, tries: 2 };

/**
 * As the public internet finds names: by asking the name servers, from this process. `servers` are the ones to ask in
 * place of the system's, for a test.
 */
export const makeNetworkLookup =
  (servers?: ReadonlyArray<string>, options: { readonly timeout: number; readonly tries: number } = NAME_SERVER): NameLookup =>
  (host, done) => {
    const resolver = new Resolver(options);
    if (servers !== undefined) resolver.setServers(servers);
    const found: { v4?: ReadonlyArray<string>; v6?: ReadonlyArray<string>; failure?: Error } = {};
    const answered = (family: "v4" | "v6") => (err: Error | null, addresses: ReadonlyArray<string>) => {
      // A name with addresses of one kind only has no answer for the other, which is no failure.
      if (err && !("code" in err && err.code === "ENODATA")) found.failure = err;
      found[family] = err ? [] : addresses;
      if (found.v4 === undefined || found.v6 === undefined) return;
      const all = [...found.v4.map((address) => ({ address, family: 4 })), ...found.v6.map((address) => ({ address, family: 6 }))];
      done(all.length === 0 ? (found.failure ?? null) : null, all);
    };
    resolver.resolve4(host, answered("v4"));
    resolver.resolve6(host, answered("v6"));
    return () => {
      resolver.cancel();
    };
  };

/** Every address that a name leads to. */
const addressesOf = (lookupName: NameLookup, host: string): Effect.Effect<ReadonlyArray<LookupAddress>, Failed> =>
  Effect.callback((resume) => {
    const stop = lookupName(host, (err, addresses) => {
      resume(err ? Effect.fail(failed(`The name "${host}" could not be looked up (${networkFailure(err)})`, true)) : Effect.succeed(addresses));
    });
    return Effect.sync(stop);
  });

/** Post the body, and answer the status. `pinned` is the address that the name was checked to lead to. */
const post = (target: WebhookTarget, pinned: LookupAddress | undefined, request: WebhookRequest): Effect.Effect<number, Failed> =>
  Effect.callback((resume) => {
    const pin: LookupFunction | undefined =
      pinned === undefined
        ? undefined
        : (_hostname, options, callback) => {
            if (options.all === true) callback(null, [pinned]);
            else callback(null, pinned.address, pinned.family);
          };
    const send = target.url.protocol === "https:" ? httpsRequest : httpRequest;
    const call = send(
      target.url,
      {
        method: "POST",
        // A connection of its own: one that is kept open would be to an address that was checked for another delivery.
        agent: false,
        headers: { ...request.headers, "Content-Length": String(Buffer.byteLength(request.body)), Connection: "close" },
        ...(pin === undefined ? {} : { lookup: pin }),
      },
      (answer) => {
        const status = answer.statusCode ?? 0;
        let read = 0;
        const done = () => resume(Effect.succeed(status));
        answer.on("data", (chunk: Buffer) => {
          read += chunk.length;
          if (read > ANSWER_MAX_BYTES) {
            answer.destroy();
            done();
          }
        });
        answer.once("end", done);
        // The status is known, which is all that is asked.
        answer.once("error", done);
      },
    );
    call.once("error", (err) => resume(Effect.fail(failed(`The receiver could not be reached (${networkFailure(err)})`, true))));
    call.end(request.body);
    return Effect.sync(() => {
      call.destroy();
    });
  });

/** What a receiver's status says of the delivery. */
const outcomeOf = (status: number): DeliveryOutcome => {
  if (status >= 200 && status < 300) return { ok: true, status };
  if (status >= 300 && status < 400) return { ok: false, status, error: `The receiver answered ${status}, a redirect, which is not followed. Give the address that it leads to`, retry: false };
  // Too early, too many and too slow pass, as what goes wrong at the receiver's end does. Any other refusal would be the same again.
  const passes = status >= 500 || status === 408 || status === 425 || status === 429;
  return { ok: false, status, error: `The receiver answered ${status}`, retry: passes };
};

export interface WebhookSenderOptions {
  /** Whether this machine and private networks may be called, which only a control plane on one's own machine allows. */
  readonly allowPrivate: boolean;
  readonly timeoutMs?: number;
  /** How a name is asked for. By default the name servers, or the system where private addresses are allowed. */
  readonly lookupName?: NameLookup;
}

export const makeWebhookSender = ({ allowPrivate, timeoutMs = WEBHOOK_TIMEOUT_MS, lookupName = allowPrivate ? systemLookup : makeNetworkLookup() }: WebhookSenderOptions): WebhookSender => {
  /** Where to send: the address as it was read, and the one that its name was checked to lead to. */
  const resolve = (url: string): Effect.Effect<{ readonly target: WebhookTarget; readonly pinned: LookupAddress | undefined }, Failed> =>
    Effect.gen(function* () {
      const target = readWebhookAddress(url, allowPrivate);
      if (typeof target === "string") return yield* Effect.fail(failed(target, false));
      if (target.isAddress) return { target, pinned: undefined };
      const addresses = yield* addressesOf(lookupName, target.host);
      const [first] = addresses;
      if (first === undefined) return yield* Effect.fail(failed(`The name "${target.host}" leads to no address`, true));
      // Never, whatever else is allowed.
      const metadata = addresses.find(({ address }) => isMetadataAddress(address));
      if (metadata !== undefined) return yield* Effect.fail(failed(metadataRefusal(target.host, metadata.address), false));
      const inside = allowPrivate ? undefined : addresses.find(({ address }) => !isPublicAddress(address));
      if (inside !== undefined) {
        return yield* Effect.fail(failed(`"${target.host}" leads to ${inside.address}, which is this machine or a private network, where a webhook is not sent`, false));
      }
      return { target, pinned: first };
    });
  const within = <A>(effect: Effect.Effect<A, Failed>, what: string): Effect.Effect<A, Failed> =>
    Effect.timeoutOrElse(effect, { duration: timeoutMs, orElse: () => Effect.fail(failed(`${what} did not answer within ${Math.round(timeoutMs / 100) / 10} seconds`, true)) });
  return {
    send: (request) =>
      resolve(request.url).pipe(
        Effect.flatMap(({ target, pinned }) => post(target, pinned, request)),
        Effect.map(outcomeOf),
        (sent) => within(sent, "The receiver"),
        Effect.catch(({ error, retry, status }) => Effect.succeed<DeliveryOutcome>({ ok: false, error, retry, ...(status === undefined ? {} : { status }) })),
      ),
    refusalOf: (url) =>
      within(resolve(url), "The name server").pipe(
        Effect.as(undefined),
        // What another try could get past is no reason to refuse the webhook.
        Effect.catch(({ error, retry }) => Effect.succeed(retry ? undefined : error)),
      ),
  };
};
