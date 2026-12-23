// @ts-check
import { fileContext, importedName, isTestFile, memberName, staticString } from "../context.mjs";

const DB_METHODS = new Set(["select", "selectDistinct", "$count", "insert", "update", "delete"]);
const DB_HANDLE_NAME = /^(?:db|tx|database)$/i;

/** @type {import('../types.ts').Rule} */
const rule = {
  meta: {
    type: "problem",
    schema: [],
    docs: {
      description:
        "Ban raw Drizzle DB queries inside packages/application and apps; route database access through owning domain services.",
    },
    messages: {
      rawDb:
        "Do not call raw Drizzle .{{method}}() outside domain services. Delegate database access to the owning domain service.",
    },
  },
  create(context) {
    const { path } = fileContext(context);
    const inScope =
      path.startsWith("packages/application/") || path.startsWith("apps/");
    if (
      !inScope ||
      isTestFile(path) ||
      path.endsWith("/testing.ts")
    ) {
      return {};
    }

    /** @type {Set<string>} */
    const dbConstructors = new Set();
    let hasDrizzleContext = false;

    for (const node of context.sourceCode.ast.body) {
      if (node.type !== "ImportDeclaration") continue;
      const source = staticString(node.source);
      if (!source) continue;
      if (
        source === "drizzle-orm" ||
        source.startsWith("drizzle-orm/") ||
        /^@domains\/[^/]+\/schema$/.test(source)
      ) {
        hasDrizzleContext = true;
      }
      for (const specifier of node.specifiers) {
        if (source.startsWith("drizzle-orm/") && importedName(specifier) === "drizzle") {
          dbConstructors.add(specifier.local.name);
          hasDrizzleContext = true;
        }
      }
    }

    /** @type {Set<string>} */
    const dbVars = new Set();

    /** @param {import('../types.ts').AstNode | null | undefined} expr */
    const isDbConstructorCall = (expr) =>
      expr?.type === "CallExpression" && expr.callee.type === "Identifier" && dbConstructors.has(expr.callee.name);

    /** @param {import('../types.ts').AstNode | null | undefined} receiver */
    const isDbReceiver = (receiver) => {
      if (receiver?.type !== "Identifier") return isDbConstructorCall(receiver);
      return dbVars.has(receiver.name) || (hasDrizzleContext && DB_HANDLE_NAME.test(receiver.name));
    };

    return {
      VariableDeclarator(node) {
        if (node.id.type === "Identifier" && isDbConstructorCall(node.init)) {
          dbVars.add(node.id.name);
        }
      },
      CallExpression(node) {
        // Track the callback parameter of db.transaction((tx) => ...)
        if (node.callee.type === "MemberExpression") {
          const calleeMethod = memberName(node.callee);
          if (calleeMethod === "transaction" && isDbReceiver(node.callee.object)) {
            const cb = node.arguments[0];
            if (
              (cb?.type === "ArrowFunctionExpression" ||
                cb?.type === "FunctionExpression") &&
              cb.params[0]?.type === "Identifier"
            ) {
              dbVars.add(cb.params[0].name);
            }
          }
        }

        if (node.callee.type !== "MemberExpression") return;
        const method = memberName(node.callee);
        if (!method || !DB_METHODS.has(method)) return;

        const parent = node.parent;
        const nextMethod =
          parent.type === "MemberExpression" && parent.object === node
            ? memberName(parent)
            : undefined;
        const receiverIsDb = isDbReceiver(node.callee.object);

        const isDrizzleQuery =
          ((method === "select" || method === "selectDistinct") && (nextMethod === "from" || receiverIsDb)) ||
          (method === "$count" && (hasDrizzleContext || receiverIsDb)) ||
          (method === "insert" && (nextMethod === "values" || receiverIsDb)) ||
          (method === "update" &&
            (nextMethod === "set" ||
              (receiverIsDb && node.arguments.length === 1))) ||
          (method === "delete" &&
            (nextMethod === "where" ||
              nextMethod === "returning" ||
              nextMethod === "run" ||
              (receiverIsDb && node.arguments.length === 1)));

        if (isDrizzleQuery) {
          context.report({
            node,
            messageId: "rawDb",
            data: { method },
          });
        }
      },
    };
  },
};

export default rule;
