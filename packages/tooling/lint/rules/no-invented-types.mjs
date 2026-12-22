// @ts-check

/** @typedef {import('../types.ts').AstNode} AstNode */

/**
 * A type parameter is taken on trust when only the answer mentions it: nothing the caller passes decides it.
 * One that a function in the answer takes as an argument is decided there.
 * @param {string} name @param {string} parameters @param {string} answer
 */
const isOnTrust = (name, parameters, answer) => {
  const mentions = new RegExp(`(?<![\\w$.])${name.replaceAll("$", "\\$")}(?![\\w$])`);
  const taken = answer.slice(0, Math.max(0, answer.lastIndexOf("=>")));
  return mentions.test(answer) && !mentions.test(parameters) && !mentions.test(taken);
};

/** @type {import('../types.ts').Rule} */
export default {
  meta: {
    type: "problem",
    schema: [],
    docs: { description: "Ban declarations that TypeScript believes without a value behind them." },
    messages: {
      declare: "`declare` promises something TypeScript cannot see. Import the real thing, or define it.",
      module: "Namespaces and module declarations change types from afar. Export from a module, and import what a library really exports.",
      definite: "`!` here promises a value that may never be set. Give it one now, or make its type include undefined and check it.",
      answerOnly:
        "Only the answer mentions the type parameter {{name}}, so the caller could name any type. Take a schema or a value of that type as an argument.",
    },
  },
  create(context) {
    /** @param {AstNode} node @param {boolean | null | undefined} declared */
    const checkDeclare = (node, declared) => {
      if (declared) context.report({ node, messageId: "declare" });
    };
    /** @param {import('../types.ts').SignatureNode} node */
    const checkTypeParameters = (node) => {
      const text = context.sourceCode;
      const answer = node.returnType ? text.getText(node.returnType.typeAnnotation) : "";
      // A constraint of another type parameter can carry one that is decided by an argument.
      const constraints = node.typeParameters?.params.map((parameter) => (parameter.constraint ? text.getText(parameter.constraint) : "")) ?? [];
      const parameters = [...node.params.map((parameter) => text.getText(parameter)), ...constraints].join("\n");
      for (const parameter of node.typeParameters?.params ?? []) {
        const name = parameter.name.name;
        if (isOnTrust(name, parameters, answer)) context.report({ node: parameter, messageId: "answerOnly", data: { name } });
      }
    };
    return {
      VariableDeclaration: (node) => checkDeclare(node, node.declare),
      ClassDeclaration: (node) => checkDeclare(node, node.declare),
      TSEnumDeclaration: (node) => checkDeclare(node, node.declare),
      TSDeclareFunction(node) {
        checkDeclare(node, node.declare);
        checkTypeParameters(node);
      },
      TSModuleDeclaration: (node) => context.report({ node, messageId: "module" }),
      TSGlobalDeclaration: (node) => context.report({ node, messageId: "module" }),
      VariableDeclarator(node) {
        if (node.definite) context.report({ node, messageId: "definite" });
      },
      PropertyDefinition(node) {
        checkDeclare(node, node.declare);
        if (node.definite) context.report({ node, messageId: "definite" });
      },
      FunctionDeclaration: checkTypeParameters,
      FunctionExpression: checkTypeParameters,
      ArrowFunctionExpression: checkTypeParameters,
      TSFunctionType: checkTypeParameters,
      TSMethodSignature: checkTypeParameters,
      TSCallSignatureDeclaration: checkTypeParameters,
    };
  },
};
