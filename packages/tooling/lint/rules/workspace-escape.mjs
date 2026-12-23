// @ts-check
import { relative, resolve, sep } from "node:path";
import { fileContext, importVisitors, workspacePackage } from "../context.mjs";

/** @type {import('../types.ts').Rule} */
const rule = {
  meta: {
    type: "problem",
    schema: [],
    docs: { description: "Keep relative imports within their package." },
    messages: {
      escape: "A relative import stays within its package, and {{specifier}} leaves it. Import another package by name, through its public entry.",
    },
  },
  create(context) {
    const { root, path } = fileContext(context);
    const own = workspacePackage(path);
    return importVisitors((specifier, node) => {
      if (!specifier.startsWith(".")) return;
      const target = relative(root, resolve(root, path, "..", specifier)).split(sep).join("/");
      if (workspacePackage(target) !== own) context.report({ node, messageId: "escape", data: { specifier } });
    });
  },
};

export default rule;
