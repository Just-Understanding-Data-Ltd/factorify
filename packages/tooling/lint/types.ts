import type { RuleTester } from "oxlint/plugins-dev";
export type Rule = Parameters<RuleTester["run"]>[1];
export type RuleContext = Parameters<NonNullable<Rule["create"]>>[0];
export type AstNode = NonNullable<
  ReturnType<RuleContext["sourceCode"]["getNodeByRangeIndex"]>
>;
type Visitor = ReturnType<NonNullable<Rule["create"]>>;
export type Visited<Key extends keyof Visitor> = Parameters<NonNullable<Visitor[Key]>>[0];
/** A function that has a body. */
export type FunctionNode = Visited<"FunctionDeclaration"> | Visited<"ArrowFunctionExpression">;
/** Anything whose type parameters the code inside it can name. */
export type GenericNode = FunctionNode | Visited<"FunctionExpression"> | Visited<"ClassDeclaration"> | Visited<"TSFunctionType"> | Visited<"TSMethodSignature">;
/** Anything that can have type parameters and an answer. */
export type SignatureNode =
  | FunctionNode
  | Visited<"TSFunctionType">
  | Visited<"TSMethodSignature">
  | Visited<"TSCallSignatureDeclaration">;
