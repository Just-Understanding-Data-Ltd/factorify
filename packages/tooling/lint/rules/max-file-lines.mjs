// @ts-check
import { fileContext } from "../context.mjs";

const DEFAULT_MODULE_LIMIT = 800;
const COMPOSITION_OR_TEST_LIMIT = 2000;

const COMPOSITION_ROOT_PATTERNS = [
  /^apps\/[^/]+\/src\/(?:index|app|cli)\.[^/]+$/,
];

const TEST_PATTERNS = [
  /\.(?:test|spec)\.[^/]+$/,
  /(?:^|\/)testing\//,
];

/**
 * The 1-based numbers of the lines that hold more than comments and blanks.
 * @param {import('../types.ts').RuleContext["sourceCode"]} source
 */
function codeLinesOf(source) {
  let code = "";
  let end = 0;
  for (const { range } of source.getAllComments()) {
    code += source.text.slice(end, range[0]) + source.text.slice(...range).replace(/[^\n]+/g, " ");
    end = range[1];
  }
  code += source.text.slice(end);
  return code.split("\n").flatMap((line, index) => (line.trim() === "" ? [] : [index + 1]));
}

/**
 * Resolve the line budget and tier label for a repo-relative POSIX path.
 * @param {string} path
 */
function resolveLimit(path) {
  if (COMPOSITION_ROOT_PATTERNS.some((pattern) => pattern.test(path))) {
    return { maxLines: COMPOSITION_OR_TEST_LIMIT, tier: "composition root" };
  }
  if (TEST_PATTERNS.some((pattern) => pattern.test(path))) {
    return { maxLines: COMPOSITION_OR_TEST_LIMIT, tier: "test" };
  }
  return { maxLines: DEFAULT_MODULE_LIMIT, tier: "module" };
}

/** @type {import('../types.ts').Rule} */
const rule = {
  meta: {
    type: "suggestion",
    schema: [],
    docs: {
      description:
        "Enforce tiered maximum code-line budgets per file to prevent monolithic AI slop and enforce SOLID, DRY, KISS modularity.",
    },
    messages: {
      tooManyLines:
        'File "{{path}}" has {{lines}} code lines, exceeding the {{tier}} limit of {{max}} lines. Keep code SOLID, DRY, and KISS, and always de-duplicate shared logic instead of copy-pasting. Split cohesive responsibilities into focused modules. If there is no established folder structure for this task in this area yet, launch 2-3 subagents to propose competing modular architectures for this part of the application, then implement the most SOLID, DRY, KISS design so the codebase grows into a clean, modular state.',
    },
  },
  create(context) {
    const { path } = fileContext(context);
    const { maxLines, tier } = resolveLimit(path);

    return {
      Program() {
        const lines = codeLinesOf(context.sourceCode);
        const breachLine = lines[maxLines];
        if (breachLine !== undefined) {
          context.report({
            loc: {
              start: { line: breachLine, column: 0 },
              end: { line: breachLine, column: 1 },
            },
            messageId: "tooManyLines",
            data: {
              path,
              lines: String(lines.length),
              max: String(maxLines),
              tier,
            },
          });
        }
      },
    };
  },
};

export default rule;
