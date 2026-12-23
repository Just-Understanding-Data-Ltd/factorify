// @ts-check
import { fileContext, importedName, isTestFile, memberName, staticString } from "../context.mjs";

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
      isTestFile(path) ||
      !(
        /^packages\/domains\/[^/]+\/src\//.test(path) ||
        path.startsWith("packages/application/src/")
      )
    )
      return {};
    const effectNames = new Set(["Effect"]);
    // Collect aliases before visiting calls, regardless of where imports appear.
    for (const node of context.sourceCode.ast.body) {
      if (node.type !== "ImportDeclaration") continue;
      const source = staticString(node.source);
      for (const binding of node.specifiers) {
        const name = importedName(binding);
        if (source === "effect" && name === "Effect")
          effectNames.add(binding.local.name);
        if (source === "effect/Effect" && binding.type === "ImportNamespaceSpecifier")
          effectNames.add(binding.local.name);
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
      // Not only its call: `program.pipe(Effect.runPromise)` runs an Effect as well.
      MemberExpression(node) {
        if (node.object.type === "Identifier" && effectNames.has(node.object.name) && memberName(node)?.startsWith("run"))
          context.report({ node, messageId: "run" });
      },
      ImportDeclaration(node) {
        if (staticString(node.source) !== "effect/Effect") return;
        for (const binding of node.specifiers)
          if (importedName(binding)?.startsWith("run")) context.report({ node: binding, messageId: "run" });
      },
    };
  },
};
export default rule;
