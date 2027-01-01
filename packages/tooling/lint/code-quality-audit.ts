import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SyntaxKind,
  isArrowFunction,
  isBinaryExpression,
  isBlock,
  isCallExpression,
  isCatchClause,
  isConditionalExpression,
  isDoStatement,
  isExportDeclaration,
  isForInStatement,
  isForOfStatement,
  isForStatement,
  isFunctionDeclaration,
  isFunctionExpression,
  isIdentifier,
  isIfStatement,
  isImportDeclaration,
  isMethodDeclaration,
  isObjectBindingPattern,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isStringLiteral,
  isSwitchStatement,
  isTryStatement,
  isTypeOfExpression,
  isVariableDeclaration,
  isVariableDeclarationList,
  isWhileStatement,
  type ArrowFunction,
  type FunctionDeclaration,
  type FunctionExpression,
  type MethodDeclaration,
  type Node,
  type SourceFile,
} from "typescript/ast";
import { API } from "typescript/sync";

type FunctionLike = FunctionDeclaration | FunctionExpression | ArrowFunction | MethodDeclaration;

export type FunctionMetrics = {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly lines: number;
  readonly statements: number;
  readonly params: number;
  readonly cyclomatic: number;
  readonly cognitive: number;
  readonly maxDepth: number;
  readonly maxCallbackDepth: number;
  readonly letCount: number;
  readonly boolLetCount: number;
  readonly nestedTernaries: number;
  readonly paramReassigns: number;
  readonly typeofChecks: number;
  readonly longConditions: number;
  readonly largeSwitches: number;
  readonly tryCatches: number;
  readonly bigDestructures: number;
  readonly churn: number;
  readonly hotspotScore: number;
};

export type FileMetrics = {
  readonly file: string;
  readonly codeLines: number;
  readonly churn: number;
  readonly maxCognitive: number;
  readonly totalCognitive: number;
  readonly maxFnLines: number;
  readonly hotspotScore: number;
  readonly importsCount: number;
  readonly typeofCount: number;
  readonly switchCount: number;
  readonly letTotal: number;
  readonly boolFlags: number;
  readonly functions: ReadonlyArray<FunctionMetrics>;
};

export type DuplicateCluster = {
  readonly locations: ReadonlyArray<string>;
  readonly preview: string;
};

export type AuditSummary = {
  readonly scannedFiles: number;
  readonly totalTrackedFiles: number;
  readonly files: ReadonlyArray<FileMetrics>;
  readonly functions: ReadonlyArray<FunctionMetrics>;
  readonly cycles: ReadonlyArray<ReadonlyArray<string>>;
  readonly duplicateClusters: ReadonlyArray<DuplicateCluster>;
};

const isTestPath = (filePath: string): boolean =>
  /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(filePath) || /(?:^|\/)testing(?:\/|\.ts$)/.test(filePath);

const isSourcePath = (filePath: string): boolean =>
  /\.[cm]?[jt]sx?$/.test(filePath) &&
  (filePath.startsWith("apps/") || filePath.startsWith("packages/") || filePath.startsWith("verticals/example/")) &&
  !filePath.includes("/dist/") &&
  !filePath.includes("/generated/");

const asFunctionLike = (node: Node): FunctionLike | undefined => {
  if (isFunctionDeclaration(node)) return node;
  if (isFunctionExpression(node)) return node;
  if (isArrowFunction(node)) return node;
  if (isMethodDeclaration(node)) return node;
  return undefined;
};

const functionNameOf = (fn: FunctionLike, sf: SourceFile): string => {
  if (!isArrowFunction(fn) && fn.name !== undefined) return fn.name.getText(sf);
  const parent = fn.parent;
  if (isVariableDeclaration(parent)) return parent.name.getText(sf);
  if (isPropertyAssignment(parent)) return parent.name.getText(sf);
  return "<anonymous>";
};

const lineOf = (sf: SourceFile, pos: number): number => {
  let line = 1;
  for (let i = 0; i < pos && i < sf.text.length; i++) {
    if (sf.text.charCodeAt(i) === 10) line++;
  }
  return line;
};

const countCodeLines = (text: string): number =>
  text.split("\n").filter((line) => {
    const trimmed = line.trim();
    return trimmed !== "" && !trimmed.startsWith("//") && !trimmed.startsWith("*") && !trimmed.startsWith("/*");
  }).length;

const countLogicalOperators = (node: Node): number => {
  let count = 0;
  const walk = (child: Node) => {
    if (isBinaryExpression(child)) {
      const op = child.operatorToken.kind;
      if (
        op === SyntaxKind.AmpersandAmpersandToken ||
        op === SyntaxKind.BarBarToken ||
        op === SyntaxKind.QuestionQuestionToken
      ) {
        count++;
      }
    }
    child.forEachChild(walk);
  };
  walk(node);
  return count;
};

const isAssignmentOp = (kind: SyntaxKind): boolean =>
  kind === SyntaxKind.EqualsToken ||
  kind === SyntaxKind.PlusEqualsToken ||
  kind === SyntaxKind.MinusEqualsToken ||
  kind === SyntaxKind.AsteriskEqualsToken ||
  kind === SyntaxKind.SlashEqualsToken;

const isLogicalOp = (kind: SyntaxKind): boolean =>
  kind === SyntaxKind.AmpersandAmpersandToken ||
  kind === SyntaxKind.BarBarToken ||
  kind === SyntaxKind.QuestionQuestionToken;

const isEffectGenCallback = (node: Node): boolean =>
  isCallExpression(node.parent) &&
  isPropertyAccessExpression(node.parent.expression) &&
  node.parent.expression.name.text === "gen";

const isLoopNode = (node: Node): boolean =>
  isForStatement(node) ||
  isForInStatement(node) ||
  isForOfStatement(node) ||
  isWhileStatement(node) ||
  isDoStatement(node);

const measureNestedCallbackDepth = (rootNode: Node, baseDepth: number): number => {
  let deepest = baseDepth;
  const walk = (child: Node, depth: number): void => {
    if (asFunctionLike(child) !== undefined && isCallExpression(child.parent) && !isEffectGenCallback(child)) {
      const next = depth + 1;
      if (next > deepest) deepest = next;
      child.forEachChild((grand) => walk(grand, next));
      return;
    }
    child.forEachChild((grand) => walk(grand, depth));
  };
  rootNode.forEachChild((child) => walk(child, baseDepth));
  return deepest;
};

interface MutableFunctionCounters {
  statements: number;
  cyclomatic: number;
  cognitive: number;
  maxDepth: number;
  maxCallbackDepth: number;
  letCount: number;
  boolLetCount: number;
  nestedTernaries: number;
  paramReassigns: number;
  typeofChecks: number;
  longConditions: number;
  largeSwitches: number;
  tryCatches: number;
  bigDestructures: number;
}

const recordLeafNodeMetrics = (
  node: Node,
  sf: SourceFile,
  paramNames: ReadonlySet<string>,
  state: MutableFunctionCounters,
): void => {
  if (isObjectBindingPattern(node) && node.elements.length > 8) state.bigDestructures++;
  if (isTypeOfExpression(node)) state.typeofChecks++;
  if (isTryStatement(node)) state.tryCatches++;
  if (isBlock(node)) state.statements += node.statements.length;

  if (isVariableDeclarationList(node) && (node.flags & 1) !== 0) {
    state.letCount += node.declarations.length;
    for (const decl of node.declarations) {
      const init = decl.initializer?.getText(sf) ?? "";
      if (init === "true" || init === "false" || init === "undefined" || init === "null") state.boolLetCount++;
    }
  }

  if (isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (isAssignmentOp(op) && isIdentifier(node.left) && paramNames.has(node.left.text)) state.paramReassigns++;
    if (isLogicalOp(op)) {
      state.cyclomatic++;
      state.cognitive++;
    }
  }
};

export const analyzeFunctionNode = (
  fn: FunctionLike,
  sf: SourceFile,
  file: string,
  churn: number,
): FunctionMetrics => {
  const startLine = lineOf(sf, fn.getStart(sf));
  const endLine = lineOf(sf, fn.getEnd());
  const paramNames = new Set<string>();
  for (const param of fn.parameters) {
    if (isIdentifier(param.name)) paramNames.add(param.name.text);
  }

  const state: MutableFunctionCounters = {
    statements: 0,
    cyclomatic: 1,
    cognitive: 0,
    maxDepth: 0,
    maxCallbackDepth: 0,
    letCount: 0,
    boolLetCount: 0,
    nestedTernaries: 0,
    paramReassigns: 0,
    typeofChecks: 0,
    longConditions: 0,
    largeSwitches: 0,
    tryCatches: 0,
    bigDestructures: 0,
  };

  const bumpDepth = (depth: number): void => {
    if (depth > state.maxDepth) state.maxDepth = depth;
  };

  const visitIf = (node: ReturnType<typeof isIfStatement> extends true ? never : Node, nesting: number, cbDepth: number): boolean => {
    if (!isIfStatement(node)) return false;
    const isElseIf = isIfStatement(node.parent) && node.parent.elseStatement === node;
    state.cyclomatic++;
    state.cognitive += isElseIf ? 1 : 1 + nesting;
    const nextNest = isElseIf ? nesting : nesting + 1;
    bumpDepth(nextNest);
    if (countLogicalOperators(node.expression) >= 4) state.longConditions++;
    visit(node.expression, nesting, cbDepth, false);
    visit(node.thenStatement, nextNest, cbDepth, false);
    if (node.elseStatement !== undefined) {
      if (isIfStatement(node.elseStatement)) {
        visit(node.elseStatement, nesting, cbDepth, false);
      } else {
        state.cognitive++;
        visit(node.elseStatement, nextNest, cbDepth, false);
      }
    }
    return true;
  };

  const visitBranch = (node: Node, nesting: number, cbDepth: number): boolean => {
    if (visitIf(node, nesting, cbDepth)) return true;
    if (isLoopNode(node) || isCatchClause(node)) {
      state.cyclomatic++;
      state.cognitive += 1 + nesting;
      const nextNest = nesting + 1;
      bumpDepth(nextNest);
      node.forEachChild((child) => visit(child, nextNest, cbDepth, false));
      return true;
    }
    if (isSwitchStatement(node)) {
      const clauses = node.caseBlock.clauses.length;
      state.cyclomatic += Math.max(1, clauses - 1);
      state.cognitive += 1 + nesting;
      if (clauses > 8) state.largeSwitches++;
      const nextNest = nesting + 1;
      bumpDepth(nextNest);
      node.forEachChild((child) => visit(child, nextNest, cbDepth, false));
      return true;
    }
    return false;
  };

  const visit = (node: Node, nesting: number, cbDepth: number, inTernary: boolean): void => {
    if (node !== fn && asFunctionLike(node) !== undefined) {
      if (isEffectGenCallback(node)) {
        node.forEachChild((child) => visit(child, nesting, cbDepth, false));
      } else if (isCallExpression(node.parent)) {
        const deepest = measureNestedCallbackDepth(node, cbDepth + 1);
        if (deepest > state.maxCallbackDepth) state.maxCallbackDepth = deepest;
      }
      return;
    }
    recordLeafNodeMetrics(node, sf, paramNames, state);
    if (visitBranch(node, nesting, cbDepth)) return;
    if (isConditionalExpression(node)) {
      state.cyclomatic++;
      state.cognitive += 1 + nesting;
      if (inTernary) state.nestedTernaries++;
      const nextNest = nesting + 1;
      bumpDepth(nextNest);
      visit(node.condition, nesting, cbDepth, false);
      visit(node.whenTrue, nextNest, cbDepth, true);
      visit(node.whenFalse, nextNest, cbDepth, true);
      return;
    }
    node.forEachChild((child) => visit(child, nesting, cbDepth, inTernary));
  };

  if (fn.body !== undefined) visit(fn.body, 0, 0, false);

  return {
    file,
    name: functionNameOf(fn, sf),
    line: startLine,
    lines: endLine - startLine + 1,
    params: fn.parameters.length,
    churn,
    hotspotScore: churn * state.cognitive,
    ...state,
  };
};

const resolveRelativeImport = (root: string, fromFile: string, specifier: string): string | undefined => {
  if (!specifier.startsWith(".")) return undefined;
  const base = normalize(join(dirname(fromFile), specifier)).split(sep).join("/");
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mjs`,
    `${base}.js`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
    `${base}/index.mjs`,
    base.replace(/\.js$/, ".ts"),
    base.replace(/\.mjs$/, ".ts"),
  ];
  return candidates.find((candidate) => !candidate.endsWith("/") && existsSync(join(root, candidate)));
};

export const findImportCycles = (graph: ReadonlyMap<string, ReadonlySet<string>>): ReadonlyArray<ReadonlyArray<string>> => {
  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: Array<string> = [];
  const sccs: Array<ReadonlyArray<string>> = [];

  const strongConnect = (vertex: string): void => {
    indices.set(vertex, nextIndex);
    lowlink.set(vertex, nextIndex);
    nextIndex++;
    stack.push(vertex);
    onStack.add(vertex);

    for (const target of graph.get(vertex) ?? []) {
      const targetIndex = indices.get(target);
      if (targetIndex === undefined) {
        strongConnect(target);
        const currentLow = lowlink.get(vertex) ?? nextIndex;
        const targetLow = lowlink.get(target) ?? nextIndex;
        lowlink.set(vertex, Math.min(currentLow, targetLow));
      } else if (onStack.has(target)) {
        const currentLow = lowlink.get(vertex) ?? nextIndex;
        lowlink.set(vertex, Math.min(currentLow, targetIndex));
      }
    }

    if (lowlink.get(vertex) === indices.get(vertex)) {
      const scc: Array<string> = [];
      for (;;) {
        const member = stack.pop();
        if (member === undefined) break;
        onStack.delete(member);
        scc.push(member);
        if (member === vertex) break;
      }
      if (scc.length > 1) sccs.push([...scc].sort());
    }
  };

  for (const vertex of graph.keys()) {
    if (!indices.has(vertex)) strongConnect(vertex);
  }
  return sccs;
};

const readChurn90d = (root: string): ReadonlyMap<string, number> => {
  const churn = new Map<string, number>();
  const result = spawnSync(
    "git",
    ["log", "--since=90 days ago", "--name-only", "--pretty=format:"],
    { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 },
  );
  for (const raw of result.stdout.split("\n")) {
    const file = raw.trim();
    if (file !== "") churn.set(file, (churn.get(file) ?? 0) + 1);
  }
  return churn;
};

const normalizeShingleLine = (line: string): string =>
  line.replace(/\/\/.*$/, "").replace(/\s+/g, " ").trim();

const isShingleCandidate = (line: string): boolean =>
  line.length >= 12 &&
  !line.startsWith("import ") &&
  !line.startsWith("export type ") &&
  !line.startsWith("export {") &&
  line !== "{" &&
  line !== "}" &&
  line !== "});" &&
  line !== ");";

const indexShingles = (
  file: string,
  text: string,
  target: Map<string, Array<{ readonly file: string; readonly line: number }>>,
): void => {
  const cleanLines: Array<{ readonly line: number; readonly text: string }> = [];
  for (const [index, raw] of text.split("\n").entries()) {
    const normalized = normalizeShingleLine(raw);
    if (isShingleCandidate(normalized)) cleanLines.push({ line: index + 1, text: normalized });
  }
  const windowSize = 10;
  for (let i = 0; i <= cleanLines.length - windowSize; i += 3) {
    const first = cleanLines[i];
    if (first === undefined) continue;
    const key = cleanLines
      .slice(i, i + windowSize)
      .map((entry) => entry.text)
      .join("\n");
    const bucket = target.get(key) ?? [];
    bucket.push({ file, line: first.line });
    target.set(key, bucket);
  }
};

export const analyzeSourceFiles = (
  typescript: Pick<API, "createSourceFile">,
  root: string,
  trackedFiles: ReadonlyArray<string>,
  churnMap: ReadonlyMap<string, number> = new Map(),
): AuditSummary => {
  const allTracked = trackedFiles.filter((file) => file !== "" && existsSync(join(root, file)) && isSourcePath(file));
  const prodFiles = allTracked.filter((file) => !isTestPath(file));

  const files: Array<FileMetrics> = [];
  const functions: Array<FunctionMetrics> = [];
  const importGraph = new Map<string, Set<string>>();
  const shingles = new Map<string, Array<{ readonly file: string; readonly line: number }>>();

  for (const file of prodFiles) {
    const text = readFileSync(join(root, file), "utf8");
    const churn = churnMap.get(file) ?? 0;
    using parsed = typescript.createSourceFile(file, text);
    const sf = parsed.sourceFile;

    const fileFns: Array<FunctionMetrics> = [];
    const edges = new Set<string>();
    const counts = { typeofCount: 0, switchCount: 0, importsCount: 0 };

    const recordModuleEdge = (specifier: string) => {
      const resolved = resolveRelativeImport(root, file, specifier);
      if (resolved !== undefined && resolved !== file) edges.add(resolved);
    };

    const walkAll = (node: Node): void => {
      if (isImportDeclaration(node) && isStringLiteral(node.moduleSpecifier)) {
        counts.importsCount++;
        recordModuleEdge(node.moduleSpecifier.text);
      } else if (
        isExportDeclaration(node) &&
        node.moduleSpecifier !== undefined &&
        isStringLiteral(node.moduleSpecifier)
      ) {
        recordModuleEdge(node.moduleSpecifier.text);
      }
      if (isTypeOfExpression(node)) counts.typeofCount++;
      if (isSwitchStatement(node)) counts.switchCount++;

      const fn = asFunctionLike(node);
      if (fn !== undefined && !isEffectGenCallback(fn)) {
        const report = analyzeFunctionNode(fn, sf, file, churn);
        fileFns.push(report);
        functions.push(report);
      }
      node.forEachChild(walkAll);
    };

    walkAll(sf);
    importGraph.set(file, edges);
    indexShingles(file, text, shingles);

    const maxCognitive = fileFns.reduce((max, fn) => Math.max(max, fn.cognitive), 0);
    files.push({
      file,
      codeLines: countCodeLines(text),
      churn,
      maxCognitive,
      totalCognitive: fileFns.reduce((sum, fn) => sum + fn.cognitive, 0),
      maxFnLines: fileFns.reduce((max, fn) => Math.max(max, fn.lines), 0),
      hotspotScore: churn * maxCognitive,
      importsCount: counts.importsCount,
      typeofCount: counts.typeofCount,
      switchCount: counts.switchCount,
      letTotal: fileFns.reduce((sum, fn) => sum + fn.letCount, 0),
      boolFlags: fileFns.reduce((sum, fn) => sum + fn.boolLetCount, 0),
      functions: fileFns,
    });
  }

  const duplicateClusters: Array<DuplicateCluster> = [];
  for (const [snippet, locs] of shingles.entries()) {
    if (new Set(locs.map((loc) => loc.file)).size < 2) continue;
    duplicateClusters.push({
      locations: [...new Set(locs.map((loc) => `${loc.file}:${loc.line}`))],
      preview: snippet.split("\n").slice(0, 3).join(" | ").slice(0, 120),
    });
  }

  return {
    scannedFiles: prodFiles.length,
    totalTrackedFiles: allTracked.length,
    files,
    functions,
    cycles: findImportCycles(importGraph),
    duplicateClusters,
  };
};

export const auditRepository = (root: string): AuditSummary => {
  const churnMap = readChurn90d(root);
  const allTracked = spawnSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 }).stdout.split("\n");
  using typescript = new API({ cwd: root });
  return analyzeSourceFiles(typescript, root, allTracked, churnMap);
};

const isBoundaryFile = (file: string): boolean =>
  file.startsWith("apps/cli/") ||
  file.startsWith("apps/control-plane/") ||
  file.includes("/use-cases.ts") ||
  file.includes("/routes");

const printReport = (summary: AuditSummary): void => {
  const fns = summary.functions;
  const thinBoundary = fns.filter((fn) => isBoundaryFile(fn.file) && (fn.lines > 80 || fn.cognitive > 15));
  const counts: ReadonlyArray<readonly [string, number]> = [
    ["1. Giant functions (>120L)", fns.filter((fn) => fn.lines > 120).length],
    ["2. High cognitive complexity (>15)", fns.filter((fn) => fn.cognitive > 15).length],
    ["3. High cyclomatic complexity (>15)", fns.filter((fn) => fn.cyclomatic > 15).length],
    ["4. Deep nesting (>4)", fns.filter((fn) => fn.maxDepth > 4).length],
    ["5. Callback pyramids (>3)", fns.filter((fn) => fn.maxCallbackDepth > 3).length],
    ["6. Mutable let soup (>4 lets/fn)", fns.filter((fn) => fn.letCount > 4).length],
    ["7. Boolean/null let flag soup (>=3)", fns.filter((fn) => fn.boolLetCount >= 3).length],
    ["8. Too many params (>5)", fns.filter((fn) => fn.params > 5).length],
    ["9. Too many statements (>50)", fns.filter((fn) => fn.statements > 50).length],
    ["10. Param reassignments", fns.filter((fn) => fn.paramReassigns > 0).length],
    ["11. Nested ternaries", fns.filter((fn) => fn.nestedTernaries > 0).length],
    ["12. Repeated typeof checks (>=3/fn)", fns.filter((fn) => fn.typeofChecks >= 3).length],
    ["13. Long boolean conditions (>=4 ops)", fns.filter((fn) => fn.longConditions > 0).length],
    ["14. Large switches (>8 cases)", fns.filter((fn) => fn.largeSwitches > 0).length],
    ["15. Large files (>400 code lines)", summary.files.filter((file) => file.codeLines > 400).length],
    ["16. Thin-boundary violations", thinBoundary.length],
    ["17. Circular file dependency SCCs", summary.cycles.length],
    ["18. Cross-file 10-line duplicate blocks", summary.duplicateClusters.length],
    ["19. Try/catch blocks in functions", fns.filter((fn) => fn.tryCatches > 0).length],
    ["20. Wide object destructures (>8 keys)", fns.filter((fn) => fn.bigDestructures > 0).length],
  ];

  console.log("=== FACTORIFY CODE QUALITY AUDIT (PRODUCTION FILES) ===");
  console.log(`Scanned production files: ${summary.scannedFiles} (total tracked TS/MJS: ${summary.totalTrackedFiles})\n`);
  for (const [label, count] of counts) {
    console.log(`  ${label.padEnd(42)} ${count}`);
  }

  console.log("\n--- TOP 25 HOTSPOTS (90-day churn x max cognitive) ---");
  for (const file of [...summary.files].sort((a, b) => b.hotspotScore - a.hotspotScore).slice(0, 25)) {
    console.log(
      `  score=${String(file.hotspotScore).padStart(5)} | churn=${String(file.churn).padStart(3)} | maxCog=${String(file.maxCognitive).padStart(3)} | maxFnL=${String(file.maxFnLines).padStart(3)} | lines=${String(file.codeLines).padStart(3)} | lets=${String(file.letTotal).padStart(2)} | ${file.file}`,
    );
  }

  console.log("\n--- TOP 25 WORST FUNCTIONS ---");
  for (const fn of [...fns].sort((a, b) => b.cognitive * 3 + b.lines - (a.cognitive * 3 + a.lines)).slice(0, 25)) {
    console.log(
      `  cog=${String(fn.cognitive).padStart(3)} cyc=${String(fn.cyclomatic).padStart(2)} depth=${fn.maxDepth} cb=${fn.maxCallbackDepth} lets=${String(fn.letCount).padStart(2)}(flag=${fn.boolLetCount}) L=${String(fn.lines).padStart(3)} stmts=${String(fn.statements).padStart(3)} churn=${String(fn.churn).padStart(2)} | ${fn.file}:${fn.line} ${fn.name}`,
    );
  }

  console.log("\n--- MUTABLE LET SOUP (>4 lets/fn, top 20) ---");
  for (const fn of fns
    .filter((item) => item.letCount > 4)
    .sort((a, b) => b.letCount - a.letCount || b.cognitive - a.cognitive)
    .slice(0, 20)) {
    console.log(
      `  lets=${String(fn.letCount).padStart(2)}(flag=${fn.boolLetCount}) cog=${String(fn.cognitive).padStart(2)} L=${String(fn.lines).padStart(3)} churn=${String(fn.churn).padStart(2)} | ${fn.file}:${fn.line} ${fn.name}`,
    );
  }

  console.log("\n--- CIRCULAR FILE DEPENDENCIES ---");
  for (const scc of summary.cycles) {
    console.log(`  CYCLE (${scc.length}): ${scc.join(" <-> ")}`);
  }

  console.log("\n--- THIN BOUNDARY VIOLATIONS (top 20) ---");
  for (const fn of [...thinBoundary].sort((a, b) => b.cognitive - a.cognitive || b.lines - a.lines).slice(0, 20)) {
    console.log(`  cog=${String(fn.cognitive).padStart(2)} L=${String(fn.lines).padStart(3)} lets=${fn.letCount} churn=${fn.churn} | ${fn.file}:${fn.line} ${fn.name}`);
  }

  console.log("\n--- PARAM REASSIGNS & NESTED TERNARIES & LARGE SWITCHES ---");
  for (const fn of fns.filter((item) => item.paramReassigns > 0).slice(0, 15)) {
    console.log(`  param-reassign(${fn.paramReassigns}): ${fn.file}:${fn.line} ${fn.name}`);
  }
  for (const fn of fns.filter((item) => item.nestedTernaries > 0).slice(0, 15)) {
    console.log(`  nested-ternary(${fn.nestedTernaries}): ${fn.file}:${fn.line} ${fn.name}`);
  }
  for (const fn of fns.filter((item) => item.largeSwitches > 0).slice(0, 15)) {
    console.log(`  large-switch: ${fn.file}:${fn.line} ${fn.name}`);
  }

  console.log("\n--- REPEATED TYPEOF CHECKS (>=3/fn, top 15) ---");
  for (const fn of fns
    .filter((item) => item.typeofChecks >= 3)
    .sort((a, b) => b.typeofChecks - a.typeofChecks)
    .slice(0, 15)) {
    console.log(`  typeof=${fn.typeofChecks} cog=${fn.cognitive} | ${fn.file}:${fn.line} ${fn.name}`);
  }

  console.log("\n--- CROSS-FILE DUPLICATE BLOCKS (top 20) ---");
  for (const cluster of summary.duplicateClusters.slice(0, 20)) {
    console.log(`  DUP [${cluster.locations.join(", ")}] :: ${cluster.preview}`);
  }
};

const entryPath = process.argv[1];
if (entryPath !== undefined && resolve(entryPath) === resolve(fileURLToPath(import.meta.url))) {
  printReport(auditRepository(process.cwd()));
}
