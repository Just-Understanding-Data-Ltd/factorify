// @ts-check
import { fileContext, memberName } from "../context.mjs";

const TESTS = new Set(["it", "test", "describe", "suite", "bench"]);
const TURNED_OFF = new Set(["skip", "only", "todo", "skipIf", "runIf", "fails"]);
const OLD_NAMES = new Set(["xit", "xtest", "xdescribe", "fit", "fdescribe"]);

/** The name a chain such as `it.concurrent.skip` or `it.each(rows)` starts from. @param {import('../types.ts').AstNode} node @returns {string | undefined} */
const rootName = (node) => {
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression") return rootName(node.object);
  return node.type === "CallExpression" ? rootName(node.callee) : undefined;
};

/** @type {import('../types.ts').Rule} */
const rule = {
  meta: {
    type: "problem",
    schema: [],
    docs: { description: "Ban tests that are skipped, expected to fail, or run alone." },
    messages: {
      off: "A test that does not run, runs alone or is meant to fail proves nothing. Fix it, or delete it and say why in the commit.",
    },
  },
  create(context) {
    if (!/\.test\.[cm]?[jt]sx?$/.test(fileContext(context).path)) return {};
    return {
      MemberExpression(node) {
        const name = memberName(node);
        const root = rootName(node.object);
        if (name === undefined || root === undefined || !TURNED_OFF.has(name)) return;
        // `skip` also hangs off the context a test is given: it("...", ({ skip }) => ...) or (ctx) => ctx.skip().
        const onContext = name === "skip" && node.parent.type === "CallExpression" && node.parent.callee === node && /^(?:ctx|context|t)$/.test(root);
        if (TESTS.has(root) || onContext) context.report({ node, messageId: "off" });
      },
      CallExpression(node) {
        const root = rootName(node.callee);
        if (root === undefined) return;
        if (OLD_NAMES.has(root)) context.report({ node, messageId: "off" });
        if (!TESTS.has(root)) return;
        for (const argument of node.arguments) {
          if (argument.type === "ObjectExpression") {
            for (const property of argument.properties) {
              if (property.type === "Property" && property.key.type === "Identifier" && TURNED_OFF.has(property.key.name)) {
                context.report({ node: property, messageId: "off" });
              }
            }
          }
          if (argument.type !== "ArrowFunctionExpression" && argument.type !== "FunctionExpression") continue;
          const given = argument.params[0];
          if (given?.type !== "ObjectPattern") continue;
          for (const property of given.properties) {
            if (property.type === "Property" && property.key.type === "Identifier" && property.key.name === "skip") {
              context.report({ node: property, messageId: "off" });
            }
          }
        }
      },
    };
  },
};
export default rule;
