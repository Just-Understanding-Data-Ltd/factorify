/**
 * Signing in to the T3 Code server of this machine without a person.
 *
 * T3's own command makes a pairing code, which only someone with access to its folder can do. The code is
 * then traded for a token the way every MCP client signs in: OAuth with PKCE. `/oauth/mcp/decision` is what
 * T3's approval page itself posts to when a person types such a code.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildSanitizedOAuthEnv, quickCommand } from "@tx-agent-kit/provider-core/node";
import { Clock, Effect, Option, Schema, Semaphore } from "effect";
import { type Reply, send, T3Error, type T3Server } from "./server";

/** Never opened: T3 answers with the code in this address, and Factorify reads it from there. */
const REDIRECT_URI = "http://127.0.0.1/factorify";
const TIMEOUT_MS = 15_000;
/** T3's program starts slowly on a busy machine. */
const PAIRING_TIMEOUT_MS = 30_000;
/** A token this close to its end is renewed first. */
const MARGIN_MS = 60 * 60_000;

const Token = Schema.fromJsonString(Schema.Struct({ accessToken: Schema.String, expiresAt: Schema.Number }));
const decodeToken = Schema.decodeUnknownOption(Token);

const tokenFile = (records: string): string => join(records, "token.json");

/** The token from an earlier sign-in; undefined when there is none, or it is about to end. */
export const keptToken = (records: string): Effect.Effect<string | undefined> =>
  Effect.gen(function* () {
    const text = yield* Effect.option(Effect.try({ try: () => readFileSync(tokenFile(records), "utf8"), catch: () => "missing" as const }));
    const token = Option.getOrUndefined(Option.flatMap(text, decodeToken));
    return token !== undefined && token.expiresAt - MARGIN_MS > (yield* Clock.currentTimeMillis) ? token.accessToken : undefined;
  });

export const keepToken = (records: string, accessToken: string, expiresAt: number): void => {
  mkdirSync(records, { recursive: true, mode: 0o700 });
  // Written beside it and moved there, so that nobody reads half a token.
  const written = `${tokenFile(records)}.${randomUUID()}`;
  writeFileSync(written, JSON.stringify({ accessToken, expiresAt }), { mode: 0o600 });
  renameSync(written, tokenFile(records));
};

const failed = (message: string) => new T3Error({ kind: "denied", message: `Could not sign in to T3 Code: ${message}` });

const read = <S extends Schema.Top & { readonly DecodingServices: never }>(what: string, schema: S, { status, text }: Pick<Reply, "status" | "text">) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
    // Not the reply itself, which may hold a code or a token.
    Effect.mapError(() => failed(`${what} (HTTP ${status})`)),
  );

const makePairingCode = ({ program, env, home }: T3Server): Effect.Effect<string, T3Error> =>
  Effect.gen(function* () {
    const args = ["auth", "pairing", "create", "--json", "--ttl", "5m", "--label", "Factorify", "--base-dir", home];
    const { code, stdout } = yield* quickCommand(program, args, buildSanitizedOAuthEnv(env), PAIRING_TIMEOUT_MS);
    const made = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ credential: Schema.String })))(stdout);
    if (code !== 0 || Option.isNone(made)) return yield* failed(`"${program} auth pairing create" made no code (it ended with ${code})`);
    return made.value.credential;
  });

const json = (body: Schema.Json) => ({ method: "POST" as const, headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body), timeoutMs: TIMEOUT_MS });

const requestToken = (server: T3Server): Effect.Effect<string, T3Error> =>
  Effect.gen(function* () {
    const code = yield* makePairingCode(server);
    const client = yield* send(server, "/oauth/mcp/register", json({ client_name: "Factorify", redirect_uris: [REDIRECT_URI] }));
    const { client_id } = yield* read("it did not register Factorify", Schema.Struct({ client_id: Schema.String }), client);
    const verifier = randomBytes(32).toString("base64url");
    const state = randomUUID();
    const decided = yield* send(
      server,
      "/oauth/mcp/decision",
      json({
        authorization: {
          response_type: "code",
          client_id,
          redirect_uri: REDIRECT_URI,
          code_challenge: createHash("sha256").update(verifier).digest("base64url"),
          code_challenge_method: "S256",
          state,
        },
        // T3 lets only full access register a project for a run's folder. The threads get less: see turn.ts.
        decision: { _tag: "pairing-code", access: "full-access", code },
      }),
    );
    const { redirectTo } = yield* read("it did not accept the pairing code", Schema.Struct({ redirectTo: Schema.String }), decided);
    const answer = URL.canParse(redirectTo) ? new URL(redirectTo).searchParams : new URLSearchParams();
    const granted = answer.get("code");
    if (granted === null || answer.get("state") !== state) return yield* failed(`it refused (${answer.get("error") ?? "no code in its answer"})`);
    const reply = yield* send(server, "/oauth/mcp/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: granted, redirect_uri: REDIRECT_URI, client_id, code_verifier: verifier }).toString(),
      timeoutMs: TIMEOUT_MS,
    });
    const token = yield* read("it gave no token", Schema.Struct({ access_token: Schema.String, expires_in: Schema.Number }), reply);
    const expiresAt = (yield* Clock.currentTimeMillis) + token.expires_in * 1_000;
    yield* Effect.try({ try: () => keepToken(server.records, token.access_token, expiresAt), catch: (cause) => failed(`its token could not be kept: ${String(cause)}`) });
    return token.access_token;
  });

const signingIn = Semaphore.makeUnsafe(1);

/** A token for this server: the kept one, unless it was `refused`, or else a new one. Turns that begin together share it. */
export const signIn = (server: T3Server, refused?: string): Effect.Effect<string, T3Error> =>
  signingIn.withPermits(1)(
    Effect.gen(function* () {
      const kept = yield* keptToken(server.records);
      return kept === undefined || kept === refused ? yield* requestToken(server) : kept;
    }),
  );
