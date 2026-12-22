// @ts-check
import { relative, resolve, sep } from "node:path";
import { fileContext, importVisitors, workspacePackage } from "../context.mjs";

/** @type {import('../types.ts').Rule} */
const rule = {
  meta: {
    type: "problem",
    schema: [],
    docs: {
      description:
        "Prevent deep relative imports from escaping a workspace package into another workspace package.",
    },
    messages: {
      escape:
        "Relative import '{{specifier}}' crosses workspace boundary from '{{source}}' into '{{target}}'. Import through the public workspace package entry instead.",
    },
  },
  create(context) {
    const { root, path } = fileContext(context);
    const sourceUnit = workspacePackage(path);
    if (!sourceUnit) return {};

    return importVisitors((specifier, node) => {
      if (!specifier.startsWith(".")) return;
      const destination = relative(root, resolve(root, path, "..", specifier))
        .split(sep)
        .join("/");
      const targetUnit = workspacePackage(destination);
      if (targetUnit && targetUnit !== sourceUnit) {
        context.report({
          node,
          messageId: "escape",
          data: {
            specifier,
            source: sourceUnit,
            target: targetUnit,
          },
        });
      }
    });
  },
};

export default rule;
