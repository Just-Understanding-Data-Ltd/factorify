import { posix } from "node:path";
import {
  isCallExpression,
  isElementAccessExpression,
  isIdentifier,
  isImportDeclaration,
  isNamedImports,
  isNamespaceImport,
  isPropertyAccessExpression,
  isStringLiteral,
  isVariableDeclaration,
  type Node,
} from "typescript/ast";
import type { API } from "typescript/sync";

type SourceFile = { readonly path: string; readonly text: string };
export type TableDeclaration = {
  name: string;
  /** What the code calls it. */
  constant: string;
  path: string;
};

/** Read only domain schemas for the project-wide ownership comparison. */
export const schemaTables = (
  typescript: Pick<API, "createSourceFile">,
  path: string,
  content: string,
): TableDeclaration[] => {
  using parsed = typescript.createSourceFile(path, content);
  const source = parsed.sourceFile;
  const factories = new Set<string>(),
    namespaces = new Set<string>();
  for (const node of source.statements) {
    if (
      !isImportDeclaration(node) ||
      !isStringLiteral(node.moduleSpecifier) ||
      node.moduleSpecifier.text !== "drizzle-orm/sqlite-core"
    )
      continue;
    const bindings = node.importClause?.namedBindings;
    if (bindings && isNamespaceImport(bindings))
      namespaces.add(bindings.name.text);
    if (bindings && isNamedImports(bindings))
      for (const binding of bindings.elements)
        if ((binding.propertyName ?? binding.name).text === "sqliteTable")
          factories.add(binding.name.text);
  }
  const tables: TableDeclaration[] = [];
  const visit = (node: Node) => {
    if (isCallExpression(node)) {
      const factory =
        (isIdentifier(node.expression) &&
          factories.has(node.expression.text)) ||
        (isPropertyAccessExpression(node.expression) &&
          isIdentifier(node.expression.expression) &&
          namespaces.has(node.expression.expression.text) &&
          node.expression.name.text === "sqliteTable") ||
        (isElementAccessExpression(node.expression) &&
          isIdentifier(node.expression.expression) &&
          namespaces.has(node.expression.expression.text) &&
          isStringLiteral(node.expression.argumentExpression) &&
          node.expression.argumentExpression.text === "sqliteTable");
      const name = node.arguments[0];
      if (factory && name && isStringLiteral(name))
        tables.push({ name: name.text, constant: isVariableDeclaration(node.parent) ? node.parent.name.getText() : name.text, path });
    }
    node.forEachChild(visit);
  };
  visit(source);
  return tables;
};
/** Every table is declared once, by one domain. */
export const checkOwnership = (tables: readonly TableDeclaration[]) => {
  const declared = new Map<string, string>();
  const failures: string[] = [];
  for (const { name, path } of tables) {
    const first = declared.get(name);
    if (first === undefined) declared.set(name, path);
    else failures.push(`${path}: table ${name} is already declared in ${first}`);
  }
  return failures;
};

/** Tests build the rows of every table, so that a new required column is filled in at one place. */
export const checkRowBuilders = (tables: ReadonlyArray<TableDeclaration>, code: ReadonlyArray<SourceFile>) =>
  tables.flatMap(({ name, constant, path }) => {
    const testing = path.replace(/schema\.ts$/, "testing.ts");
    const builder = `rowBuilder(${constant})`;
    if (code.some((file) => file.path === testing && file.text.includes(builder))) return [];
    const factory = `create${constant.charAt(0).toUpperCase()}${constant.slice(1)}Factory`;
    return [`${testing}: table ${name} has no row builder. Add \`export const ${factory} = ${builder}\`, and export the file as "./testing"`];
  });

/** A domain's package is named after its folder, so that an import shows which domain it is from. */
export const checkDomainNames = (domains: ReadonlyArray<{ readonly directory: string; readonly name: string }>) =>
  domains.flatMap(({ directory, name }) => {
    const expected = `@domains/${directory.slice(directory.lastIndexOf("/") + 1)}`;
    return name === expected ? [] : [`${directory}/package.json: name it ${expected}, not ${name}`];
  });

/** Check declared workspace dependencies, including schema-only edges. */
export const checkDependencyCycles = (
  graph: Readonly<Record<string, readonly string[]>>,
) => {
  const failures: string[] = [],
    visited = new Set<string>(),
    active: string[] = [];
  const visit = (name: string) => {
    if (active.includes(name)) {
      failures.push(
        `Circular package dependency: ${[...active.slice(active.indexOf(name)), name].join(" -> ")}`,
      );
      return;
    }
    if (visited.has(name)) return;
    active.push(name);
    for (const dependency of graph[name] ?? [])
      if (dependency in graph) visit(dependency);
    active.pop();
    visited.add(name);
  };
  for (const name of Object.keys(graph)) visit(name);
  return failures;
};

/** The test that a written rule names has to name the rule, and `// @spec` can name only a rule that exists. */
export const checkInvariants = (designs: ReadonlyArray<SourceFile>, code: ReadonlyArray<SourceFile>) => {
  const rules = designs.flatMap(({ path, text }) =>
    text.split(/^ *- id: (?=INV-)/m).slice(1).map((rule) => ({
      path,
      id: /^\S+/.exec(rule)?.[0] ?? "",
      test: /^ *test_ref: (\S+)/m.exec(rule)?.[1],
    })),
  );
  const ids = new Set(rules.map(({ id }) => id));
  const named = new Map(
    code.map(({ path, text }) => [path, new Set([...text.matchAll(/^ *\/\/ @spec (.+)$/gm)].flatMap(([, list = ""]) => list.match(/INV-[\w-]+/g) ?? []))]),
  );
  return [
    ...rules.flatMap(({ path, id, test }, index) => [
      ...(rules.findIndex((other) => other.id === id) < index ? [`${path}: ${id} is there twice`] : []),
      ...(test === undefined ? [`${path}: ${id} names no test. Add its test_ref`] : named.get(test)?.has(id) ? [] : [`${path}: ${id} names ${test}, which has no "// @spec ${id}"`]),
    ]),
    ...[...named].flatMap(([path, specs]) => [...specs].filter((id) => !ids.has(id)).map((id) => `${path}: there is no rule ${id} in docs/tx/design`)),
  ];
};

const withoutExamples = (text: string) => text.replaceAll(/^ *```[\s\S]*?^ *```/gm, "");
/** What GitHub calls the headings of a document, for a link to lead to them. A second one of the same words gets a number. */
const headingsOf = (text: string): ReadonlySet<string> => {
  const slugs = [...withoutExamples(text).matchAll(/^#+ (.+)$/gm)].map(([, heading = ""]) =>
    heading.replaceAll(/\]\([^)]*\)/g, "").replaceAll(/[^\p{L}\p{N} _-]/gu, "").trim().toLowerCase().replaceAll(" ", "-"),
  );
  return new Set(slugs.map((slug, index) => ((before) => (before === 0 ? slug : `${slug}-${before}`))(slugs.slice(0, index).filter((other) => other === slug).length)));
};

/** A link in a document leads to a file that is there, and to a heading that it has. */
export const checkLinks = (documents: ReadonlyArray<SourceFile>, files: ReadonlyArray<string>) => {
  const headings = new Map(documents.map(({ path, text }) => [path, headingsOf(text)]));
  return documents.flatMap(({ path, text }) =>
    [...withoutExamples(text).matchAll(/\]\((?![a-z]+:)([^)#\s]*)(?:#([^)\s]*))?\)/g)].flatMap(([, to = "", heading]) => {
      const target = to === "" ? path : posix.join(posix.dirname(path), to).replace(/\/$/, "");
      const link = `${path}: it links to ${to}${heading === undefined ? "" : `#${heading}`}`;
      if (!files.some((file) => file === target || file.startsWith(`${target}/`))) return [`${link}, which is not there`];
      return heading === undefined || headings.get(target)?.has(heading) !== false ? [] : [`${link}, and ${target} has no such heading`];
    }),
  );
};
