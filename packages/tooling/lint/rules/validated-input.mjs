// @ts-check
import { effectNames } from "../context.mjs";

const UNCHECKED = new Set(["Schema.Unknown", "Schema.Any"]);

/** @type {import('../types.ts').Rule} */
export default {
  meta: {
    type: "problem",
    schema: [],
    docs: {
      description:
        "Ban unknown, Schema.Unknown and Schema.Any: outside data is decoded where it arrives, from text or bytes straight into a concrete schema.",
    },
    messages: {
      unknown:
        "Use a concrete type. Decode outside data where it arrives, for example with Schema.fromJsonString.",
      schema:
        "Schema.Unknown and Schema.Any permit unvalidated internal data. Define a concrete schema.",
    },
  },
  create(context) {
    const nameOf = effectNames(context);
    /** @param {import('../types.ts').AstNode} node */
    const checkSchema = (node) => {
      if (UNCHECKED.has(nameOf(node))) context.report({ node, messageId: "schema" });
    };
    return {
      TSUnknownKeyword: (node) => context.report({ node, messageId: "unknown" }),
      MemberExpression: checkSchema,
      ImportSpecifier: checkSchema,
    };
  },
};
