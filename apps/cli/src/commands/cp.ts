/** `factorify cp`: any use case of the control plane, called as it is and answered as it answers. */
import {
  type ControlPlaneClientError,
  controlPlaneCatalog,
  type ControlPlaneReply,
  findCatalogEntry,
  type UseCaseContract,
} from "@factorify/application/control-plane/catalog";
import { listed } from "@factorify/application/control-plane/schemas";
import { Effect, Option, Result, Schema, SchemaAST, SchemaIssue } from "effect";
import type { ControlPlane } from "../control-plane";
import { type Command, type CommandFailure, type CommandResult, misuse, printed } from "./command";
import { decodeJson } from "./json-text";

/** What the control plane answers, as it sent it. */
export const relay = (plane: ControlPlane, call: Effect.Effect<ControlPlaneReply, ControlPlaneClientError>): Effect.Effect<CommandResult, CommandFailure> =>
  Effect.matchEffect(call, {
    onSuccess: ({ text }) => Effect.succeed(printed(text)),
    onFailure: ({ reason, message, text }) => {
      if (reason === "transport") return Effect.fail(plane.silent(message));
      // Refused before sending: print what the control plane answers to the same input.
      if (reason === "input") return Effect.succeed(printed(JSON.stringify({ error: message, code: "bad_request" }), 1));
      // The control plane answers everything with JSON, so this came from a proxy or another server.
      return Effect.succeed({ exitCode: 1, stdout: `${text}\n`, stderr: reason === "decode" ? "The answer is not JSON, so it is not the control plane's. Is the address right?\n" : "" });
    },
  });

const usage = [
  "Usage: factorify cp list [--json]",
  "       factorify cp <use-case-id> [--<field> <value> ...] [--json '{...}']",
  "A flag is read as the use case takes it: as text, or as a number, true, false or a list in JSON.",
];

export const cpList: Command = {
  usage,
  takes: { words: [0, 0], values: [], switches: ["json"] },
  run: ({ switches }) => {
    if (switches.has("json")) {
      const entries = controlPlaneCatalog.map(({ id, summary, auth, http, effects }) => ({ id, method: http.method, path: http.path, auth, readOnly: effects.readOnly, spends: effects.spends, summary }));
      return Effect.succeed(printed(JSON.stringify(entries, null, 2)));
    }
    const width = Math.max(...controlPlaneCatalog.map(({ id }) => id.length));
    const lines = controlPlaneCatalog.map(
      ({ id, http, summary, effects }) => `${id.padEnd(width)}  ${http.method} ${http.path}  ${summary}${effects.spends ? " Can start work that costs money." : ""}`,
    );
    return Effect.succeed(printed(lines.join("\n")));
  },
};

const decodeJsonObject = Schema.decodeEffect(Schema.fromJsonString(Schema.JsonObject));
const issuesOf = SchemaIssue.makeFormatterStandardSchemaV1();

const fieldsOf = ({ input }: UseCaseContract): ReadonlyArray<string> | undefined => {
  const ast = SchemaAST.toEncoded(input.ast);
  return SchemaAST.isObjects(ast) ? ast.propertySignatures.map(({ name }) => String(name)) : undefined;
};

/** The flags that a use case does not take as the text they are, read as JSON: a number, `true`, a list. */
const notText = (entry: UseCaseContract, input: Schema.JsonObject, flags: Readonly<Record<string, string>>): Schema.JsonObject => {
  const read = Schema.decodeUnknownResult(entry.input, { errors: "all" })(input);
  if (Result.isSuccess(read)) return {};
  const refused = new Set(issuesOf(read.failure.issue).issues.map(({ path }) => path?.[0]));
  return Object.fromEntries(
    Object.entries(flags).flatMap(([name, text]) => (refused.has(name) ? Option.toArray(Option.map(decodeJson(text), (value) => [name, value] as const)) : [])),
  );
};

/** One use case, with its input from `--name value` flags, over the fields of an optional `--json '{...}'` object. */
export const cpCall: Command = {
  usage,
  takes: { words: [1, 1], values: "any", switches: [] },
  run: Effect.fnUntraced(function* ({ words: [id = ""], values }, { plane }) {
    if (id === "help") return printed(usage.join("\n"));
    const entry = findCatalogEntry(id);
    if (!entry) return yield* misuse(`Unknown use case: ${id}. Run 'pnpm factorify cp list' for every id.`);
    const { json = "{}", ...flags } = Object.fromEntries(values);
    const input = { ...(yield* decodeJsonObject(json).pipe(Effect.mapError(() => misuse("--json must be a JSON object")))), ...flags };
    // The control plane would leave it out, and decay the arms of every factory when --factoryId is misspelled.
    const fields = fieldsOf(entry);
    const unknown = Object.keys(input).find((name) => fields?.includes(name) === false);
    if (unknown !== undefined) return yield* misuse(`${id} has no field "${unknown}". ${fields?.length ? `It takes: ${listed(fields)}` : "It takes none."}`);
    return yield* relay(plane, plane.call(entry, { ...input, ...notText(entry, input, flags) }));
  }),
};
