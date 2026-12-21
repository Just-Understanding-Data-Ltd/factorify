import { readFile } from "node:fs/promises";
import { Schema } from "effect";
import { stripJsonc } from "@tx-agent-kit/runtime/json";

export type Json = typeof Schema.Json.Type;
export type JsonObject = typeof Schema.JsonObject.Type;

export const decodeJsonObject = Schema.decodeUnknownSync(Schema.JsonObject);
const decodeEnvironments = Schema.decodeUnknownSync(
  Schema.Struct({
    env: Schema.optionalKey(Schema.Record(Schema.String, Schema.JsonObject)),
  }),
);

/** The database bindings of one Wrangler environment. */
export const Resources = Schema.Struct({
  d1_databases: Schema.optionalKey(
    Schema.Array(Schema.Record(Schema.String, Schema.String)),
  ),
  hyperdrive: Schema.optionalKey(
    Schema.Array(Schema.Struct({ binding: Schema.String, id: Schema.String })),
  ),
});
export type Resources = typeof Resources.Type;
export const decodeResources = Schema.decodeUnknownSync(Resources);
/** database/bindings.json: saved Resources by app, then by Wrangler environment. */
export const decodeSavedBindings = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.Record(Schema.String, Resources)),
  ),
);

/** Reads a wrangler.jsonc file. Keys this tooling does not model pass through unchanged. */
export const readWranglerConfig = async (path: string): Promise<JsonObject> =>
  decodeJsonObject(JSON.parse(stripJsonc(await readFile(path, "utf8"))));

/** The top-level ("local") settings followed by each named environment. */
export const wranglerEnvironments = (
  config: JsonObject,
): ReadonlyArray<readonly [string, JsonObject]> => [
  ["local", config],
  ...Object.entries(decodeEnvironments(config).env ?? {}),
];

/** Applies `update` to the top-level settings and to every named environment. */
export const mapWranglerEnvironments = (
  config: JsonObject,
  update: (environment: string, settings: JsonObject) => JsonObject,
): JsonObject => {
  const { env } = decodeEnvironments(config);
  const local = update("local", config);
  if (env === undefined) return local;
  return setKeys(local, {
    env: Object.fromEntries(
      Object.entries(env).map(([name, settings]) => [name, update(name, settings)]),
    ),
  });
};

/**
 * Sets keys on a JSON object without reordering it: existing keys keep their position, new keys
 * are appended, and a key whose patch value is undefined is removed.
 */
export const setKeys = (
  object: JsonObject,
  patch: Readonly<Record<string, Json | undefined>>,
): JsonObject => {
  const result: Record<string, Json> = {};
  for (const [key, value] of Object.entries(object)) {
    const next = Object.hasOwn(patch, key) ? patch[key] : value;
    if (next !== undefined) result[key] = next;
  }
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(object, key) && value !== undefined) result[key] = value;
  }
  return result;
};
