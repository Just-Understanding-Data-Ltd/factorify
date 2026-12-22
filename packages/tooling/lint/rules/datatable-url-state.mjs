// @ts-check
import { fileContext } from "../context.mjs";

const URL_BACKED_KEYS = new Set(["sortKey", "sortDir", "page", "pageSize", "value"]);

/**
 * Enforces that every DataTable view binds its sort, filter/search, and pagination
 * to URL query parameters (via readTableUrlState + navigatePush/navigateReplace)
 * rather than ephemeral component-local model state, so every view is shareable via URL.
 * @type {import('../types.ts').Rule}
 */
const rule = {
  meta: {
    type: "problem",
    schema: [],
    docs: {
      description:
        "Require DataTable sort, search/filter, and pagination state to sync with URL query parameters for shareable links.",
    },
    messages: {
      missingUrlNavigation:
        'DataTable in "{{path}}" must bind sort, filter, and pagination state to URL query parameters via readTableUrlState + navigatePush/navigateReplace so views are shareable by URL.',
      localModelTableState:
        'DataTable prop "{{prop}}" in "{{path}}" reads component-local "model.*" instead of URL query state. Derive it from h.props / readTableUrlState(h.props, ...) and update via navigatePush/navigateReplace.',
    },
  },
  create(context) {
    const { path } = fileContext(context);
    if (
      path.endsWith("/data-table.ts") ||
      /.(?:test|spec).[^/]+$/.test(path)
    ) {
      return {};
    }

    let hasUrlNavImport = false;
    /** @type {Array<import('../types.ts').AstNode>} */
    const dataTableCalls = [];

    return {
      ImportDeclaration(node) {
        const specifiers = node.specifiers ?? [];
        for (const spec of specifiers) {
          const importedName = spec.type === "ImportSpecifier" && spec.imported?.type === "Identifier" ? spec.imported.name : (spec.local?.name ?? "");
          if (
            importedName === "readTableUrlState" ||
            importedName === "navigatePush" ||
            importedName === "navigateReplace"
          ) {
            hasUrlNavImport = true;
          }
        }
      },
      CallExpression(node) {
        if (node.callee?.type === "Identifier" && node.callee.name === "DataTable") {
          dataTableCalls.push(node);
          const optsArg = node.arguments?.[1];
          if (optsArg?.type !== "ObjectExpression") return;

          for (const prop of optsArg.properties ?? []) {
            if (prop.type !== "Property" || prop.key?.type !== "Identifier") continue;
            const sectionName = prop.key.name;
            if (sectionName !== "sort" && sectionName !== "pagination" && sectionName !== "search") {
              continue;
            }
            if (prop.value?.type !== "ObjectExpression") continue;
            for (const sub of prop.value.properties ?? []) {
              if (sub.type !== "Property" || sub.key?.type !== "Identifier") continue;
              if (!URL_BACKED_KEYS.has(sub.key.name)) continue;
              if (
                sub.value?.type === "MemberExpression" &&
                sub.value.object?.type === "Identifier" &&
                sub.value.object.name === "model"
              ) {
                context.report({
                  node: sub,
                  messageId: "localModelTableState",
                  data: { prop: `${sectionName}.${sub.key.name}`, path },
                });
              }
            }
          }
        }
      },
      "Program:exit"() {
        const first = dataTableCalls[0];
        if (first && !hasUrlNavImport) {
          context.report({
            node: first,
            messageId: "missingUrlNavigation",
            data: { path },
          });
        }
      },
    };
  },
};

export default rule;
