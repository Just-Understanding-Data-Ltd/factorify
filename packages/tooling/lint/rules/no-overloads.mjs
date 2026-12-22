// @ts-check
import { fileContext, exceptions } from "../context.mjs";

/**
 * TypeScript compares an overload with its implementation only loosely, so an overload can promise what
 * the body does not do. The few that a caller's types cannot do without are in the rule's `reviewed` option.
 * @type {import('../types.ts').Rule}
 */
const rule = {
  meta: {
    type: "problem",
    schema: [{ type: "object", properties: { reviewed: { type: "array", items: { type: "string" } } }, additionalProperties: false }],
    docs: { description: "Ban function overloads." },
    messages: {
      overload:
        "TypeScript does not check that the body keeps an overload's promise. Write one signature, with a union of argument lists if needed, or two functions.",
    },
  },
  create(context) {
    const { path } = fileContext(context);
    const reviewed = exceptions(context, "reviewed");
    return {
      TSDeclareFunction(node) {
        if (node.declare || reviewed.has(`${path}#${node.id?.name}`)) return;
        context.report({ node, messageId: "overload" });
      },
      MethodDefinition(node) {
        if (node.value.type === "TSEmptyBodyFunctionExpression") context.report({ node, messageId: "overload" });
      },
    };
  },
};
export default rule;
