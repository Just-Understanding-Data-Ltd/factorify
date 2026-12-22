// @ts-check
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

/** @type {Map<string, string>} */
const repoRootCache = new Map();

/** @type {Map<string, readonly string[]>} */
const domainNamesCache = new Map();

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

/** @param {string} root */
export function domainNames(root) {
  const key = resolve(root);
  const cached = domainNamesCache.get(key);
  if (cached !== undefined) return cached;
  const domainsDir = join(key, "packages/domains");
  const names = existsSync(domainsDir)
    ? readdirSync(domainsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    : [];
  domainNamesCache.set(key, names);
  return names;
}

/**
 * The package names whose source lives in packages/domains/*, read from each domain's package.json.
 * @param {string} root
 */
export function domainPackageNames(root) {
  const key = resolve(root);
  const cached = domainPackagesCache.get(key);
  if (cached !== undefined) return cached;
  const names = new Set(
    domainNames(key).flatMap((directory) => {
      const manifest = join(key, "packages/domains", directory, "package.json");
      if (!existsSync(manifest)) return [];
      const name = /"name"\s*:\s*"([^"]+)"/.exec(readFileSync(manifest, "utf8"))?.[1];
      return name === undefined ? [] : [name];
    }),
  );
  domainPackagesCache.set(key, names);
  return names;
}

export function clearDomainNamesCache() {
  domainNamesCache.clear();
  domainPackagesCache.clear();
  repoRootCache.clear();
}

/**
 * Identify the owning workspace unit for a repo-relative POSIX path.
 * Returns undefined for repo-root configuration files outside workspace dirs.
 * @param {string} path
 */
export function workspacePackage(path) {
  const domain = /^(packages\/domains\/[^/]+)(?:\/|$)/.exec(path);
  if (domain) return domain[1];
  const tooling = /^(packages\/tooling\/[^/]+)(?:\/|$)/.exec(path);
  if (tooling) return tooling[1];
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

/**
 * Extract full textual SQL content from a string literal or interpolated template literal.
 * Never returns undefined just because a template literal contains `${...}` expressions.
 * @param {import('./types.ts').AstNode | null | undefined} node
 * @param {(expr: import('./types.ts').AstNode) => string | undefined} [resolveExpression]
 */
export function sqlText(node, resolveExpression) {
  if (node?.type === "Literal" && typeof node.value === "string")
    return node.value;
  if (node?.type === "TemplateLiteral") {
    let result = "";
    for (let index = 0; index < node.quasis.length; index++) {
      const quasi = node.quasis[index];
      result += quasi?.value.cooked ?? quasi?.value.raw ?? "";
      if (index < node.expressions.length) {
        const expr = node.expressions[index];
        const resolved =
          expr && resolveExpression ? resolveExpression(expr) : undefined;
        result += resolved ?? " ? ";
      }
    }
    return result;
  }
  return undefined;
}

/** @param {import('./types.ts').AstNode} node */
export function memberName(node) {
  if (node.type !== "MemberExpression") return undefined;
  return !node.computed && node.property.type === "Identifier"
    ? node.property.name
    : staticString(node.property);
}

/**
 * The exceptions a rule is given in .oxlintrc.json, each `path#name`. exceptions.test.ts holds the whole list.
 * @param {import('./types.ts').RuleContext} context
 */
export function reviewedNames(context) {
  const option = context.options[0];
  const listed = typeof option === "object" && option !== null && !Array.isArray(option) ? option.reviewed : undefined;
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
