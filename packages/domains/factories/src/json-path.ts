import { Schema } from "effect";

export type JsonVal = string | number | boolean | null | ReadonlyArray<JsonVal> | { readonly [k: string]: JsonVal };

const ARRAY_INDEX = /^(0|[1-9]\d*)$/;

type JsonContainer = ReadonlyArray<JsonVal> | { readonly [k: string]: JsonVal };

// Array.isArray alone does not narrow a ReadonlyArray out of a union.
const isJsonArray = Schema.is(Schema.Array(Schema.Json));

const readOwnJson = (container: JsonContainer, key: string): JsonVal | undefined => {
  if (isJsonArray(container)) {
    if (key === "length") return container.length;
    return ARRAY_INDEX.test(key) ? container[Number(key)] : undefined;
  }
  return Object.hasOwn(container, key) ? container[key] : undefined;
};

/**
 * Reads a dot path through own JSON properties only, so inherited members such
 * as `constructor` or `__proto__` never resolve.
 */
export const readJsonPath = (root: JsonVal | undefined, dotPath: string): JsonVal | undefined => {
  let cur = root;
  for (const part of dotPath.split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = readOwnJson(cur, part);
  }
  return cur;
};
