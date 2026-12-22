// @ts-check
import { fileContext, memberName, staticString } from "../context.mjs";

/** @type {import('../types.ts').Rule} */
const rule = {
  meta: {
    type: "problem",
    schema: [],
    docs: {
      description:
        "Preserve typed Effect failures, ban raw Promises, and run Effects only at platform boundaries.",
    },
    messages: {
      throw: "Use a typed Effect failure instead of throwing in Effect core.",
      async: "Compose Effects instead of async functions in Effect core.",
      run: "Run Effects only at a platform boundary, not inside Effect core.",
      promise:
        "Do not construct Promises in Effect core. Use Effect.callback or boundary adapters instead.",
    },
  },
  create(context) {
    const { path } = fileContext(context);
    if (
      /\.test\.[cm]?tsx?$/.test(path) ||
      !(
        /^packages\/domains\/[^/]+\/src\//.test(path) ||
        path.startsWith("packages/application/src/")
      )
    )
      return {};
    const effectNames = new Set(["Effect"]);
    const runners = new Set();
    // Collect aliases before visiting calls, regardless of where imports appear.
    for (const node of context.sourceCode.ast.body) {
      if (node.type !== "ImportDeclaration") continue;
      const source = staticString(node.source);
      for (const binding of node.specifiers) {
        const importedName =
          binding.type === "ImportSpecifier"
            ? binding.imported.type === "Identifier"
              ? binding.imported.name
              : binding.imported.value
            : undefined;
        if (source === "effect" && importedName === "Effect")
          effectNames.add(binding.local.name);
        if (source === "effect/Effect") {
          if (binding.type === "ImportNamespaceSpecifier")
            effectNames.add(binding.local.name);
          if (importedName?.startsWith("run")) runners.add(binding.local.name);
        }
      }
    }
    /** @param {import('../types.ts').AstNode} node */
    const checkAsync = (node) => {
      if ("async" in node && node.async)
        context.report({ node, messageId: "async" });
    };
    return {
      ThrowStatement: (node) => context.report({ node, messageId: "throw" }),
      FunctionDeclaration: checkAsync,
      FunctionExpression: checkAsync,
      ArrowFunctionExpression: checkAsync,
      NewExpression(node) {
        const callee = node.callee;
        if (
          (callee.type === "Identifier" && callee.name === "Promise") ||
          (callee.type === "MemberExpression" &&
            callee.object.type === "Identifier" &&
            callee.object.name === "globalThis" &&
            memberName(callee) === "Promise")
        ) {
          context.report({ node, messageId: "promise" });
        }
      },
      CallExpression(node) {
        const callee = node.callee;
        const isRun =
          (callee.type === "Identifier" && runners.has(callee.name)) ||
          (callee.type === "MemberExpression" &&
            callee.object.type === "Identifier" &&
            effectNames.has(callee.object.name) &&
            memberName(callee)?.startsWith("run"));
        if (!isRun) return;
        context.report({ node, messageId: "run" });
      },
    };
  },
};
export default rule;
