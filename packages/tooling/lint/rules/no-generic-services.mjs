// @ts-check
import { importedName, memberName, staticString } from "../context.mjs";

/**
 * Effect finds a service by its key alone, so a `Box<string>` would be handed out where a `Box<number>` is asked for.
 * Effect's own diagnostic for this, genericEffectServices, only knows version 3 since it moved to the Go compiler.
 * @type {import('../types.ts').Rule}
 */
const rule = {
  meta: {
    type: "problem",
    schema: [],
    docs: { description: "Ban type parameters on Effect services." },
    messages: {
      generic:
        "Effect finds a service by its key, so this one is the same whatever its type arguments are. Declare one service for each type, or put the type parameter on a method.",
    },
  },
  create(context) {
    const contexts = new Set();
    const services = new Set();
    for (const node of context.sourceCode.ast.body) {
      if (node.type !== "ImportDeclaration") continue;
      const source = staticString(node.source);
      for (const binding of node.specifiers) {
        const name = importedName(binding);
        if (source === "effect" && name === "Context") contexts.add(binding.local.name);
        if (source === "effect/Context") {
          if (binding.type === "ImportNamespaceSpecifier") contexts.add(binding.local.name);
          if (name === "Service") services.add(binding.local.name);
        }
      }
    }
    /** @param {import('../types.ts').Visited<"ClassDeclaration">} node */
    const check = (node) => {
      if (!node.typeParameters || !node.superClass) return;
      let base = node.superClass;
      // Context.Service<Self, Shape>()("key") is a call of a call.
      while (base.type === "CallExpression") base = base.callee;
      const isService =
        (base.type === "Identifier" && services.has(base.name)) ||
        (base.type === "MemberExpression" &&
          base.object.type === "Identifier" &&
          contexts.has(base.object.name) &&
          memberName(base) === "Service");
      if (isService) context.report({ node: node.id ?? node, messageId: "generic" });
    };
    return { ClassDeclaration: check, ClassExpression: check };
  },
};
export default rule;
