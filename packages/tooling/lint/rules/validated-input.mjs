// @ts-check
import { memberName, staticString } from "../context.mjs";

const BANNED_SCHEMA_PROPS = new Set(["Unknown", "Any"]);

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
    const schemaNames = new Set(["Schema"]);
    for (const node of context.sourceCode.ast.body) {
      if (node.type !== "ImportDeclaration") continue;
      const source = staticString(node.source);
      for (const specifier of node.specifiers) {
        if (
          source === "effect" &&
          specifier.type === "ImportSpecifier" &&
          specifier.imported.type === "Identifier" &&
          specifier.imported.name === "Schema"
        )
          schemaNames.add(specifier.local.name);
        if (
          source === "effect/Schema" &&
          specifier.type === "ImportNamespaceSpecifier"
        )
          schemaNames.add(specifier.local.name);
        if (
          source === "effect/Schema" &&
          specifier.type === "ImportSpecifier" &&
          specifier.imported.type === "Identifier" &&
          BANNED_SCHEMA_PROPS.has(specifier.imported.name)
        )
          context.report({ node: specifier, messageId: "schema" });
      }
    }
    return {
      TSUnknownKeyword: (node) => context.report({ node, messageId: "unknown" }),
      MemberExpression(node) {
        if (
          node.object.type === "Identifier" &&
          schemaNames.has(node.object.name) &&
          BANNED_SCHEMA_PROPS.has(memberName(node) ?? "")
        )
          context.report({ node, messageId: "schema" });
      },
    };
  },
};
