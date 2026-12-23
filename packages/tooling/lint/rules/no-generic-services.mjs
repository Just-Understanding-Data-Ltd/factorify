// @ts-check
import { effectNames } from "../context.mjs";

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
    docs: { description: "Ban Effect services that are made inside something with type parameters." },
    messages: {
      generic:
        "Effect finds a service by its key, so this one is the same for every type that the code around it is used with. Declare one service for each type, outside, or put the type parameter on a method.",
    },
  },
  create(context) {
    const nameOf = effectNames(context);
    return {
      CallExpression(node) {
        if (!/^Context\.(?:Service|Reference)$/.test(nameOf(node.callee))) return;
        /** @type {import('../types.ts').AstNode | null} */
        let around = node.parent;
        while (around && !("typeParameters" in around && around.typeParameters)) around = around.parent;
        if (around) context.report({ node, messageId: "generic" });
      },
    };
  },
};
export default rule;
