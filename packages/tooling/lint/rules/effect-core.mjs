// @ts-check
import { effectNames, fileContext, isTestFile } from "../context.mjs";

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
    const nameOf = effectNames(context);
    /** @param {import('../types.ts').AstNode} node */
    const checkAsync = (node) => {
      if ("async" in node && node.async)
        context.report({ node, messageId: "async" });
    };
    /** Not only its call: `program.pipe(Effect.runPromise)` runs an Effect as well. @param {import('../types.ts').AstNode} node */
    const checkRun = (node) => {
      if (nameOf(node).startsWith("Effect.run")) context.report({ node, messageId: "run" });
    };
    return {
      ThrowStatement: (node) => context.report({ node, messageId: "throw" }),
      FunctionDeclaration: checkAsync,
      FunctionExpression: checkAsync,
      ArrowFunctionExpression: checkAsync,
      NewExpression(node) {
        if (/^(?:globalThis\.)?Promise$/.test(nameOf(node.callee))) context.report({ node, messageId: "promise" });
      },
      MemberExpression: checkRun,
      ImportSpecifier: checkRun,
    };
  },
};
export default rule;
