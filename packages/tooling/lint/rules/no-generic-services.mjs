// @ts-check
import { importedName, memberName, staticString } from "../context.mjs";

/**
 * Effect finds a service by its key alone, so a `Box<string>` would be handed out where a `Box<number>` is asked for.
 * TypeScript refuses type parameters on a service's class, but not a service that is made inside a generic function.
 * Effect's own diagnostic for this, genericEffectServices, only knows version 3 since it moved to the Go compiler.
 * @type {import('../types.ts').Rule}
 */
const rule = {
  meta: {
    type: "problem",
    schema: [],
    docs: { description: "Ban Effect services whose type depends on a type parameter." },
    messages: {
      generic:
        "Effect finds a service by its key, so this one is the same whatever {{name}} is. Declare one service for each type, or put the type parameter on a method.",
    },
  },
  create(context) {
    const contexts = new Set();
    const makers = new Set();
    for (const node of context.sourceCode.ast.body) {
      if (node.type !== "ImportDeclaration") continue;
      const source = staticString(node.source);
      for (const binding of node.specifiers) {
        const name = importedName(binding);
        if (source === "effect" && name === "Context") contexts.add(binding.local.name);
        if (source === "effect/Context") {
          if (binding.type === "ImportNamespaceSpecifier") contexts.add(binding.local.name);
          if (name === "Service" || name === "Reference") makers.add(binding.local.name);
        }
      }
    }
    /** @param {import('../types.ts').AstNode} callee */
    const makesService = (callee) =>
      (callee.type === "Identifier" && makers.has(callee.name)) ||
      (callee.type === "MemberExpression" &&
        callee.object.type === "Identifier" &&
        contexts.has(callee.object.name) &&
        /^(?:Service|Reference)$/.test(memberName(callee) ?? ""));

    /** The type parameters of everything around the code being read, from the outside in. @type {Array<ReadonlySet<string>>} */
    const around = [];
    /** How much of that is around the service whose type arguments are being read. @type {number | undefined} */
    let aroundService;
    /** @param {import('../types.ts').GenericNode} node */
    const enter = (node) => void around.push(new Set(node.typeParameters?.params.map(({ name }) => name.name)));
    const leave = () => void around.pop();
    return {
      FunctionDeclaration: enter,
      "FunctionDeclaration:exit": leave,
      FunctionExpression: enter,
      "FunctionExpression:exit": leave,
      ArrowFunctionExpression: enter,
      "ArrowFunctionExpression:exit": leave,
      ClassDeclaration: enter,
      "ClassDeclaration:exit": leave,
      ClassExpression: enter,
      "ClassExpression:exit": leave,
      TSFunctionType: enter,
      "TSFunctionType:exit": leave,
      TSMethodSignature: enter,
      "TSMethodSignature:exit": leave,
      TSTypeParameterInstantiation({ parent }) {
        if (aroundService === undefined && parent.type === "CallExpression" && makesService(parent.callee)) aroundService = around.length;
      },
      "TSTypeParameterInstantiation:exit"({ parent }) {
        if (parent.type === "CallExpression" && makesService(parent.callee)) aroundService = undefined;
      },
      TSTypeReference({ typeName }) {
        if (aroundService === undefined || typeName.type !== "Identifier") return;
        const { name } = typeName;
        const declared = around.map((names) => names.has(name)).lastIndexOf(true);
        if (declared !== -1 && declared < aroundService) context.report({ node: typeName, messageId: "generic", data: { name } });
      },
    };
  },
};
export default rule;
