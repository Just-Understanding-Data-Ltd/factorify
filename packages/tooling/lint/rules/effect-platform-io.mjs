// @ts-check
import { fileContext, importVisitors, isTestFile } from "../context.mjs";

const BANNED_IO_MODULES = new Set([
  "node:fs",
  "node:fs/promises",
  "fs",
  "fs/promises",
  "node:child_process",
  "child_process",
]);

/** @type {import('../types.ts').Rule} */
const rule = {
  meta: {
    type: "problem",
    schema: [],
    docs: {
      description:
        "Prefer @effect/platform-node FileSystem and Command over raw node:fs and node:child_process in the CLI.",
    },
    messages: {
      platformIo:
        "Avoid raw '{{specifier}}' in CLI code. Use @effect/platform-node (FileSystem, Command, Path) instead.",
    },
  },
  create(context) {
    const { path } = fileContext(context);
    if (!path.startsWith("apps/cli/src/") || isTestFile(path)) return {};
    return importVisitors((specifier, node) => {
      if (BANNED_IO_MODULES.has(specifier)) context.report({ node, messageId: "platformIo", data: { specifier } });
    });
  },
};

export default rule;
