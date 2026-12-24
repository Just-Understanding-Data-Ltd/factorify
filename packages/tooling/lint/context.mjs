// @ts-check
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

/** @type {Map<string, string>} */
const repoRootCache = new Map();

/** @type {Map<string, ReadonlySet<string>>} */
const domainPackagesCache = new Map();

/** @param {string} cwd */
export function repositoryRoot(cwd) {
  const start = resolve(cwd);
  const cached = repoRootCache.get(start);
  if (cached !== undefined) return cached;
  let directory = start;
  while (!existsSync(join(directory, "pnpm-workspace.yaml"))) {
    const parent = dirname(directory);
    if (parent === directory) {
      repoRootCache.set(start, start);
      return start;
    }
    directory = parent;
  }
  repoRootCache.set(start, directory);
  return directory;
}

/** @param {import('./types.ts').RuleContext} context */
export function fileContext(context) {
  const root = repositoryRoot(context.cwd);
  const path = relative(root, resolve(context.cwd, context.filename))
    .split(sep)
    .join("/");
  return { root, path, owner: /^packages\/domains\/([^/]+)\//.exec(path)?.[1] };
}

/**
 * The package names whose source lives in packages/domains/*, read from each domain's package.json.
 * @param {string} root
 */
export function domainPackageNames(root) {
  const key = resolve(root);
  const cached = domainPackagesCache.get(key);
  if (cached !== undefined) return cached;
  const domains = join(key, "packages/domains");
  const names = new Set(
    (existsSync(domains) ? readdirSync(domains) : []).flatMap((directory) => {
      const manifest = join(domains, directory, "package.json");
      if (!existsSync(manifest)) return [];
      const name = /"name"\s*:\s*"([^"]+)"/.exec(readFileSync(manifest, "utf8"))?.[1];
      return name === undefined ? [] : [name];
    }),
  );
  domainPackagesCache.set(key, names);
  return names;
}

/**
 * The package that a path, given from the root, lies in; undefined for the verticals and the files at the root.
 * @param {string} path
 */
export function workspacePackage(path) {
  const grouped = /^(packages\/(?:domains|media|providers|tooling)\/[^/]+)(?:\/|$)/.exec(path);
  if (grouped) return grouped[1];
  const pkg = /^(packages\/[^/]+)(?:\/|$)/.exec(path);
  if (pkg) return pkg[1];
  const app = /^(apps\/[^/]+)(?:\/|$)/.exec(path);
  if (app) return app[1];
  return undefined;
}

/** @param {import('./types.ts').AstNode | null | undefined} node */
export function staticString(node) {
  if (node?.type === "Literal" && typeof node.value === "string")
    return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}

/** @param {string} path */
export const isTestFile = (path) => /\.test\.[cm]?tsx?$/.test(path);

/** A test, or the `testing.ts` that tests share. @param {string} path */
export const isForTests = (path) => isTestFile(path) || path.endsWith("/testing.ts");

/**
 * Calls `check` with what a file imports, in every way that it can.
 * @param {(specifier: string, node: import('./types.ts').AstNode) => void} check
 */
export function importVisitors(check) {
  /** @param {import('./types.ts').AstNode | null | undefined} node */
  const visit = (node) => {
    const specifier = staticString(node);
    if (specifier !== undefined && node != null) check(specifier, node);
  };
  return {
    ImportDeclaration: (/** @type {import('./types.ts').Visited<"ImportDeclaration">} */ node) => visit(node.source),
    ExportNamedDeclaration: (/** @type {import('./types.ts').Visited<"ExportNamedDeclaration">} */ node) => visit(node.source),
    ExportAllDeclaration: (/** @type {import('./types.ts').Visited<"ExportAllDeclaration">} */ node) => visit(node.source),
    ImportExpression: (/** @type {import('./types.ts').Visited<"ImportExpression">} */ node) => visit(node.source),
    TSImportType: (/** @type {import('./types.ts').Visited<"TSImportType">} */ node) => visit(node.source),
    TSExternalModuleReference: (/** @type {import('./types.ts').Visited<"TSExternalModuleReference">} */ node) => visit(node.expression),
    CallExpression: (/** @type {import('./types.ts').Visited<"CallExpression">} */ node) => {
      if (node.callee.type === "Identifier" && node.callee.name === "require") visit(node.arguments[0]);
    },
  };
}

/**
 * The name something is exported under where it is imported from; undefined for a default or namespace import.
 * @param {import('./types.ts').Visited<"ImportDeclaration">["specifiers"][number]} binding
 */
export function importedName(binding) {
  if (binding.type !== "ImportSpecifier") return undefined;
  return binding.imported.type === "Identifier" ? binding.imported.name : binding.imported.value;
}

/** @param {import('./types.ts').AstNode} node */
export function memberName(node) {
  if (node.type !== "MemberExpression") return undefined;
  return !node.computed && node.property.type === "Identifier"
    ? node.property.name
    : staticString(node.property);
}

/**
 * Tells what an import or a member is called where it comes from: "Effect.runSync" for `Effect.runSync`, for `Fx.runSync`
 * and `E.Effect.runSync`, whatever this file calls Effect, and for a `runSync` that it imports from "effect/Effect".
 * What it does not import from Effect goes by its own name, so a module that another file hands on is found as well.
 * @param {import('./types.ts').RuleContext} context
 */
export function effectNames(context) {
  /** @type {Map<string, string>} */
  const imported = new Map();
  for (const node of context.sourceCode.ast.body) {
    if (node.type !== "ImportDeclaration") continue;
    const [library = "", ...modules] = node.source.value.split("/");
    if (library !== "effect") continue;
    const module = modules.at(-1) ?? library;
    for (const binding of node.specifiers) {
      const name = importedName(binding);
      imported.set(binding.local.name, name === undefined ? module : `${module}.${name}`);
    }
  }
  /** @param {import('./types.ts').AstNode} node @returns {string} empty for what has no name, such as a call */
  const nameOf = (node) => {
    if (node.type === "ImportSpecifier") return nameOf(node.local);
    if (node.type === "Identifier") return imported.get(node.name) ?? node.name;
    // Only the last part of what it belongs to counts: `E.Effect` is Effect, and `globalThis.JSON` is JSON.
    return node.type === "MemberExpression" ? `${nameOf(node.object).split(".").at(-1)}.${memberName(node) ?? ""}` : "";
  };
  return nameOf;
}

/**
 * The exceptions a rule is given in .oxlintrc.json. exceptions.test.ts holds the whole list.
 * @param {import('./types.ts').RuleContext} context
 * @param {"reviewed" | "legacy"} list `reviewed` entries are each `path#name`, `legacy` ones a path
 */
export function exceptions(context, list) {
  const option = context.options[0];
  const listed = typeof option === "object" && option !== null && !Array.isArray(option) ? option[list] : undefined;
  return new Set(Array.isArray(listed) ? listed.filter((entry) => typeof entry === "string") : []);
}

/**
 * The name a function is declared with, or that of the constant it is assigned to.
 * @param {import('./types.ts').FunctionNode} node
 */
export function functionName(node) {
  if (node.type !== "ArrowFunctionExpression" && node.id) return node.id.name;
  return node.parent.type === "VariableDeclarator" && node.parent.id.type === "Identifier" ? node.parent.id.name : undefined;
}
