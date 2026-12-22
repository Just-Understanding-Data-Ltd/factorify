// @ts-check
import { fileContext, functionName, exceptions } from "../context.mjs";

/**
 * TypeScript believes a written `x is T` whatever the body does. It checks the ones it infers itself, so a
 * guard needs no annotation when its body narrows, and a schema's `Schema.is` gives one that is checked
 * at run time. The guards that can be neither are listed in the rule's `reviewed` option.
 * @type {import('../types.ts').Rule}
 */
const rule = {
  meta: {
    type: "problem",
    schema: [{ type: "object", properties: { reviewed: { type: "array", items: { type: "string" } } }, additionalProperties: false }],
    docs: { description: "Ban hand-written type predicates and assertion functions." },
    messages: {
      predicate:
        "TypeScript believes a written type predicate without checking the body. Remove it and let TypeScript infer it, or use Schema.is(TheSchema).",
      asserts:
        "TypeScript believes an `asserts` function without checking the body. Decode the value with a schema, or narrow it with an `if` that fails.",
      ignores: "This type predicate does not look at the value it describes, so it is a cast. Check the value, or use Schema.is(TheSchema).",
    },
  },
  create(context) {
    const { path } = fileContext(context);
    const reviewed = exceptions(context, "reviewed");

    /** @param {import('../types.ts').FunctionNode} node */
    const check = (node) => {
      const predicate = node.returnType?.typeAnnotation;
      if (predicate?.type !== "TSTypePredicate" || !node.body) return;
      if (predicate.asserts) return context.report({ node: predicate, messageId: "asserts" });
      const subject = predicate.parameterName.type === "Identifier" ? predicate.parameterName.name : "this";
      if (!new RegExp(`\\b${subject}\\b`).test(context.sourceCode.getText(node.body))) {
        return context.report({ node: predicate, messageId: "ignores" });
      }
      if (!reviewed.has(`${path}#${functionName(node)}`)) context.report({ node: predicate, messageId: "predicate" });
    };
    return { FunctionDeclaration: check, FunctionExpression: check, ArrowFunctionExpression: check };
  },
};
export default rule;
