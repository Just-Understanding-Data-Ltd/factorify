import ts from "typescript";
export type TableDeclaration = {
  name: string;
  owner: string | undefined;
  path: string;
};

/** Read only domain schemas for the project-wide ownership comparison. */
export const schemaTables = (
  path: string,
  content: string,
): TableDeclaration[] => {
  const source = ts.createSourceFile(
    path,
    content,
    ts.ScriptTarget.Latest,
    true,
  );
  const owner = /^packages\/domains\/([^/]+)\//.exec(path)?.[1];
  const factories = new Set<string>(),
    namespaces = new Set<string>();
  for (const node of source.statements) {
    if (
      !ts.isImportDeclaration(node) ||
      !ts.isStringLiteral(node.moduleSpecifier) ||
      node.moduleSpecifier.text !== "drizzle-orm/sqlite-core"
    )
      continue;
    const bindings = node.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings))
      namespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings))
      for (const binding of bindings.elements)
        if ((binding.propertyName ?? binding.name).text === "sqliteTable")
          factories.add(binding.name.text);
  }
  const tables: TableDeclaration[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const factory =
        (ts.isIdentifier(node.expression) &&
          factories.has(node.expression.text)) ||
        (ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          namespaces.has(node.expression.expression.text) &&
          node.expression.name.text === "sqliteTable") ||
        (ts.isElementAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          namespaces.has(node.expression.expression.text) &&
          ts.isStringLiteral(node.expression.argumentExpression) &&
          node.expression.argumentExpression.text === "sqliteTable");
      const name = node.arguments[0];
      if (factory && name && ts.isStringLiteral(name))
        tables.push({ name: name.text, owner, path });
    }
    ts.forEachChild(node, visit);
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
