/**
 * What every surface knows about a control-plane use case without running it: its id, who may call
 * it, where HTTP serves it, the input it takes and the answer it gives. This module and the area files
 * beside it import only `effect` and browser-safe schemas, so a CLI, a browser or an MCP client can read
 * the catalog without the SQLite store, the repositories or Node.
 *
 * `output` declares the answer as the JSON that travels: what a domain owns comes from that domain's /api
 * (or from the SDK's /protocol), where the domain takes its own type from the same schema, and the contract
 * only puts such parts together. Wrap a schema that fills in defaults in `Schema.toType`, write a field that
 * may be absent with `Schema.optionalKey`, and use the wide type (`Schema.String`) for a column that old rows
 * may fill with anything, because an answer that is not as declared is refused. Fields that are not declared
 * do not leave the control plane. The CLI and the workers may be newer than the control plane they ask, so a
 * field added to an answer that they read is `optionalKey` until no control plane without it is left.
 */
import { Option, Schema, SchemaGetter } from "effect";

/**
 * Who may call a use case: a worker holding the bearer token, an operator on the tailnet,
 * or an outside sender whose body the use case itself verifies against an HMAC signature.
 */
export type ControlPlaneAuth = "worker-bearer" | "tailscale-operator" | "signed-webhook";

type ControlPlaneHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface UseCaseHttp<S = never> {
  readonly method: ControlPlaneHttpMethod;
  readonly path: string;
  /**
   * The path it had before, which it is served at as well. A client uses that one when the input has all it takes,
   * because it may be newer than the control plane it asks, and an older one knows no other.
   */
  readonly alsoAt?: string;
  readonly successStatus?: number;
  /**
   * Picks the status from the result, for a use case whose outcomes answer differently (201 only
   * when it created something). Wins over `successStatus`. Annotate its parameter with the part
   * of the result it reads; `run` must return a result of that shape.
   */
  readonly status?: (output: S) => number;
  /**
   * The input field that receives the request body as text, unparsed, for a use case that checks a
   * signature over the exact bytes sent. The body is then not read as JSON.
   */
  readonly rawBodyField?: string;
  /** The input field that receives the request headers, names lower-cased. */
  readonly headersField?: string;
  /**
   * It hands something to its caller, so it is not carried out for one that has hung up before its turn came, as after
   * the control plane stood still. Whatever else such a caller asked for or told still counts.
   */
  readonly onlyWhileConnected?: true;
  /** The answers besides the usual one that a caller should be ready for, and what each says. */
  readonly otherStatuses?: Readonly<Record<number, string>>;
}

export interface UseCaseEffects {
  readonly readOnly: boolean;
  readonly destructive: boolean;
  readonly idempotent: boolean;
  /** It may set paid agent work going: it queues runs, now or on a schedule, or sends a waiting one on. */
  readonly spends: boolean;
}

/** What 402 says wherever a run would be started for a workspace. */
export const WORKSPACE_SPENT = "The workspace of the runs has spent its monthly budget, so nothing was queued. The code is `budget_exceeded`, and `details` say what was spent";

export const READ: UseCaseEffects = { readOnly: true, destructive: false, idempotent: true, spends: false };
export const WRITE: UseCaseEffects = { readOnly: false, destructive: false, idempotent: false, spends: false };
export const WRITE_IDEMPOTENT: UseCaseEffects = { ...WRITE, idempotent: true };
/** It removes or stops something. Doing it again changes nothing more. */
export const DELETE: UseCaseEffects = { ...WRITE_IDEMPOTENT, destructive: true };
export const SPENDS: UseCaseEffects = { ...WRITE, spends: true };

/** The part of a use case every surface shares. The server adds its services and `run`. */
export interface UseCaseContract {
  /** `<area>.<verb>`, unique across the control plane, e.g. `schedules.create`. */
  readonly id: string;
  readonly summary: string;
  /** What a caller has to know that the summary leaves out, for the MCP tool and the API reference. */
  readonly details?: string;
  readonly auth: ControlPlaneAuth;
  /**
   * Who else may call an operator's use case once an operator token is set: "workers", which need it
   * to do their job, with their own token, or "anyone", without one. Absent for operators only.
   */
  readonly alsoFor?: "workers" | "anyone";
  /**
   * Where the HTTP surface serves it. Query parameters, body fields and path parameters
   * (`:scheduleId`) are merged into the input in that order, so a path parameter wins and a body
   * cannot point the call at another record. Query values arrive as strings.
   */
  readonly http: UseCaseHttp;
  /**
   * One flat input for every surface: HTTP query, JSON body and path params, CLI flags or MCP
   * arguments. A use case whose rules depend on who is calling adds the transport-filled `caller`
   * field on the server; it is never part of the contract.
   */
  readonly input: Schema.Decoder<object>;
  /** The answer of a call that succeeds. */
  readonly output: Schema.Codec<object, object>;
  /** What it does to the world, which `contract` asks of everything but a GET: a GET only reads. */
  readonly effects?: UseCaseEffects;
}

/** Asks for an output that reads as it is written: a client is told what is sent, so there is nothing to turn it into. */
type PlainOutput<A, E> = [E] extends [A] ? object : { readonly output: Schema.Codec<A, A> };

/** Declare a use case's contract; the literal types (its id, method and path) are kept. */
export const contract = <const C extends UseCaseContract>(
  spec: C & (C["http"]["method"] extends "GET" ? object : { readonly effects: UseCaseEffects }) & PlainOutput<C["output"]["Type"], C["output"]["Encoded"]>,
): C => spec;

/** What a call of an operation answers with. */
export type AnswerOf<C extends Pick<UseCaseContract, "output">> = C["output"]["Type"];

/** The names of the parameters in a route's path. */
export const pathParameters = (path: string): ReadonlyArray<string> => Array.from(path.matchAll(/\/:([^/]+)/g), ([, name = ""]) => name);

/** The area of an id: `schedules` for `schedules.create`. */
export const useCaseArea = (id: string): string => id.split(".")[0] ?? id;

/** The answer of a call that has nothing to tell but that it was done. */
export const Done = Schema.Struct({ ok: Schema.Literal(true) });

/** What a call about one run has to name. */
export const RunIdInput = Schema.Struct({ runId: Schema.String });

/** An optional text field of a query, and what it does. */
export const QueryText = (description: string) => Schema.optional(Schema.String).annotate({ description });

/** The workspace that a list or a count is narrowed to. Without one it takes every run. */
export const QueryWorkspace = QueryText("Only what belongs to this workspace: nothing of another workspace, and nothing of a run that belongs to none.");

/**
 * The workspace that was asked for. Only a query value of nothing at all asks for none, as with every other filter.
 * Anything else is taken as it is written, blanks too: a name that no workspace can have then finds nothing, where
 * one that was tidied into no name would have found the runs of every workspace.
 */
export const namedWorkspace = (workspaceId: string | undefined): string | undefined => (workspaceId === "" ? undefined : workspaceId);

/** The end of a page: whether there is another, and the cursor that asks for it. */
export const PageEndFields = { hasMore: Schema.Boolean, nextCursor: Schema.NullOr(Schema.String) };

export const QueryCursor = QueryText("`nextCursor` of the page before.");

/**
 * A whole-number query field such as `?limit=`: text over HTTP, a number from MCP. SQLite refuses a
 * fractional LIMIT, so the value is rounded down; anything absent, not a number or not positive
 * gives the fallback rather than an error, and a larger one than `most` gives that.
 */
export const QueryWholeNumber = (fallback: number, description: string, most = Number.POSITIVE_INFINITY) =>
  Schema.optional(Schema.Union([Schema.String, Schema.Finite])).annotate({ description: `${description} By default ${fallback}.` }).pipe(
    Schema.decodeTo(Schema.Number, {
      decode: SchemaGetter.transformOptional((raw: Option.Option<string | number | undefined>) => {
        const n = Math.floor(Number(Option.getOrUndefined(raw)));
        return Option.some(Number.isFinite(n) && n > 0 ? Math.min(n, most) : fallback);
      }),
      encode: SchemaGetter.String(),
    }),
  );

const MOST_PER_PAGE = 200;
/** How many a page of a list holds: `usual` unless the caller asks for another number. */
export const QueryPageSize = (usual: number) => QueryWholeNumber(usual, `How many, up to ${MOST_PER_PAGE}.`, MOST_PER_PAGE);

/** A query flag such as `?rootsOnly=true`: set for true, and for the exact text "true". */
export const QueryFlag = (description: string) =>
  Schema.optional(Schema.Union([Schema.String, Schema.Boolean])).annotate({ description }).pipe(
    Schema.decodeTo(Schema.Boolean, {
      decode: SchemaGetter.transformOptional((raw: Option.Option<string | boolean | undefined>) =>
        Option.some(String(Option.getOrUndefined(raw)) === "true"),
      ),
      encode: SchemaGetter.String(),
    }),
  );
