// @ts-check
import { memberName, staticString } from "../context.mjs";

const DECODE = "decode the text with a schema: Schema.decodeEffect(Schema.fromJsonString(TheSchema))(text).";

/**
 * Built-ins that answer `any`, or that write to a typed object without checking the value, as
 * lib.es*.d.ts declares them. The type-aware typescript/no-unsafe-* rules catch any other `any` where it
 * is used; these are named so that the message can say what to write instead.
 * @type {ReadonlyMap<string, string>}
 */
const UNCHECKED_BUILT_INS = new Map([
  ["Object.assign", "Object.assign changes an object without checking the new values against its type. Build a new object with spread, or set the property directly."],
  ["Object.create", "Object.create answers `any`. Use an object literal, a class or a Map."],
  ["Object.defineProperty", "Object.defineProperty changes an object without checking the value against its type. Set the property directly, or put it in the literal."],
  ["Object.defineProperties", "Object.defineProperties changes an object without checking the values against its type. Put the properties in the literal."],
  ["Object.getPrototypeOf", "Object.getPrototypeOf answers `any`. Compare with instanceof, or decode the value with a schema."],
  ["Object.setPrototypeOf", "Object.setPrototypeOf answers `any` and changes what an object is behind its type. Use a class."],
  ["Reflect.apply", "Reflect.apply answers `any`. Call the function directly."],
  ["Reflect.construct", "Reflect.construct answers `any`. Use new with the class itself."],
  ["Reflect.defineProperty", "Reflect.defineProperty changes an object without checking the value against its type. Set the property directly."],
  ["Reflect.get", "Reflect.get answers `any`. Read the property directly, after an `in` check when it may be missing."],
  ["Reflect.getPrototypeOf", "Reflect.getPrototypeOf hides what an object is. Compare with instanceof, or decode the value with a schema."],
  ["Reflect.set", "Reflect.set changes an object without checking the value against its type. Set the property directly."],
  ["Reflect.setPrototypeOf", "Reflect.setPrototypeOf changes what an object is behind its type. Use a class."],
]);

/** Effect's own casts. */
const EFFECT_CASTS = new Set(["cast", "hole"]);

/** Library calls whose type argument is believed, not checked: `sql<number>`...`` and the like. */
const BELIEVED_TYPE_ARGUMENTS = new Map([
  ["sql", "sql<T> only claims what the query answers. Give it a decoder: sql`...`.mapWith(column), or mapWith(Number)."],
  ["$type", "$type<T>() only claims what a column holds. Use the column's `enum` option, or decode the column with a schema."],
  ["querySelector", "querySelector<T> only claims which element it finds. Leave the type out and narrow with instanceof."],
  ["querySelectorAll", "querySelectorAll<T> only claims which elements it finds. Leave the type out and narrow with instanceof."],
  ["closest", "closest<T> only claims which element it finds. Leave the type out and narrow with instanceof."],
  ["importActual", "importActual<T> only claims what a module exports. Import the module normally."],
]);

/** @type {import('../types.ts').Rule} */
export default {
  meta: {
    type: "problem",
    schema: [],
    docs: { description: "Ban library calls that hand out `any` or take a type on trust." },
    messages: {
      json: `.json() answers \`any\`. Read .text() instead, and ${DECODE}`,
      parse: `JSON.parse answers \`any\`. Instead, ${DECODE}`,
      builtIn: "{{message}}",
      cast: "This function changes a type without checking the value. Decode the value with a schema, or narrow it.",
      mock: "vi.fn() without a type fits anywhere. Name what it stands in for, such as vi.fn<() => void>(), or pass the implementation.",
      proxy: "A Proxy claims its target's type whatever its handlers answer. Write a real object of that type.",
      importModule: "import() of a computed path answers `any`. Decode the module: import(path).then(Schema.decodeUnknownPromise(TheSchema)).",
    },
  },
  create(context) {
    const casts = new Set();
    const modules = new Set(["Function"]);
    for (const node of context.sourceCode.ast.body) {
      if (node.type !== "ImportDeclaration") continue;
      const source = staticString(node.source);
      if (source !== "effect" && source !== "effect/Function") continue;
      for (const binding of node.specifiers) {
        if (binding.type === "ImportNamespaceSpecifier" && source === "effect/Function") modules.add(binding.local.name);
        if (binding.type !== "ImportSpecifier" || binding.imported.type !== "Identifier") continue;
        if (binding.imported.name === "Function") modules.add(binding.local.name);
        if (EFFECT_CASTS.has(binding.imported.name)) {
          casts.add(binding.local.name);
          context.report({ node: binding, messageId: "cast" });
        }
      }
    }

    /** @param {import('../types.ts').AstNode | null | undefined} node @returns {string | undefined} */
    const nameOf = (node) => {
      if (node?.type === "Identifier") return node.name;
      return node?.type === "MemberExpression" ? memberName(node) : undefined;
    };
    /** @param {import('../types.ts').AstNode} node @param {string | undefined} name @param {boolean} typed */
    const checkTypeArgument = (node, name, typed) => {
      const message = typed && name !== undefined ? BELIEVED_TYPE_ARGUMENTS.get(name) : undefined;
      if (message !== undefined) context.report({ node, messageId: "builtIn", data: { message } });
    };

    return {
      MemberExpression(node) {
        // `globalThis.JSON.parse` is `JSON.parse`.
        const owner = nameOf(node.object);
        const name = memberName(node);
        if (owner === undefined || name === undefined) return;
        if (owner === "JSON" && name === "parse") {
          const call = node.parent;
          // On its own line it only checks that the text is JSON, and hands out nothing.
          const onlyChecks = call.type === "CallExpression" && call.callee === node && call.parent.type === "ExpressionStatement";
          if (!onlyChecks) context.report({ node, messageId: "parse" });
          return;
        }
        if (modules.has(owner) && EFFECT_CASTS.has(name)) context.report({ node, messageId: "cast" });
        const message = UNCHECKED_BUILT_INS.get(`${owner}.${name}`);
        if (message !== undefined) context.report({ node, messageId: "builtIn", data: { message } });
      },
      VariableDeclarator(node) {
        // `const { parse } = JSON` would hide the name from the check above.
        if (node.id.type !== "ObjectPattern") return;
        const owner = nameOf(node.init);
        if (owner === "JSON" || owner === "Reflect") {
          context.report({ node, messageId: "builtIn", data: { message: `Call ${owner}'s functions by their full name, so the checks on them can see it.` } });
        }
      },
      CallExpression(node) {
        const name = nameOf(node.callee);
        if (name === "json" && node.callee.type === "MemberExpression" && node.arguments.length === 0) {
          context.report({ node, messageId: "json" });
        }
        if (name === "fn" && node.callee.type === "MemberExpression" && nameOf(node.callee.object) === "vi" && node.arguments.length === 0 && !node.typeArguments) {
          context.report({ node, messageId: "mock" });
        }
        checkTypeArgument(node, name, node.typeArguments != null);
      },
      TaggedTemplateExpression: (node) => checkTypeArgument(node, nameOf(node.tag), node.typeArguments != null),
      NewExpression(node) {
        if (nameOf(node.callee) === "Proxy") context.report({ node, messageId: "proxy" });
      },
      ImportExpression(node) {
        if (staticString(node.source) !== undefined) return;
        // Awaited or passed to .then() it is a plain `any`, which the no-unsafe-* rules follow. They miss a returned Promise<any>.
        const parent = node.parent;
        if (parent.type === "AwaitExpression" || (parent.type === "MemberExpression" && memberName(parent) === "then")) return;
        context.report({ node, messageId: "importModule" });
      },
    };
  },
};
