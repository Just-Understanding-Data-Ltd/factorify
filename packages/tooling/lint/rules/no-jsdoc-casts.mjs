// @ts-check
import { fileContext } from "../context.mjs";

const TAG = /@(?:type|param|arg|argument|returns?|typedef|property|prop|template|this|satisfies|extends|augments|implements|enum)\s*\{/g;

/** The text between a tag's braces, which may hold braces of their own. @param {string} comment @param {number} start */
const typeText = (comment, start) => {
  let depth = 1;
  let end = start;
  while (end < comment.length && depth > 0) {
    if (comment[end] === "{") depth += 1;
    if (comment[end] === "}") depth -= 1;
    end += 1;
  }
  return comment.slice(start, end - 1).trim();
};

/**
 * In a .js or .mjs file the types are in comments, which the rules for TypeScript's syntax do not read.
 * @type {import('../types.ts').Rule}
 */
const rule = {
  meta: {
    type: "problem",
    schema: [],
    docs: { description: "Ban casts, `any`, predicates and overloads written in JSDoc." },
    messages: {
      cast: "A @type comment before a parenthesis is a type assertion. Put @type on a declaration, or narrow the value.",
      any: "This JSDoc type switches checking off. Name the real type, from types.ts if need be.",
      predicate: "TypeScript believes a written type predicate without checking the body. Remove it and let TypeScript infer it.",
      overload: "TypeScript does not check that the body keeps an @overload's promise. Write one signature.",
    },
  },
  create(context) {
    if (!/\.[cm]?jsx?$/.test(fileContext(context).path)) return {};
    return {
      Program(node) {
        const source = context.sourceCode;
        for (const comment of source.getAllComments()) {
          if (comment.type !== "Block" || !comment.value.startsWith("*")) continue;
          const text = comment.value;
          /** @param {string} messageId */
          const report = (messageId) => context.report({ node, loc: comment.loc, messageId });
          if (/@(?:type|satisfies)\b/.test(text) && /^\s*\(/.test(source.text.slice(comment.range[1]))) report("cast");
          if (/@overload\b/.test(text)) report("overload");
          for (const match of text.matchAll(TAG)) {
            const type = typeText(text, match.index + match[0].length);
            if (/(?<![\w.'"])(?:any|unknown|Function|Object)(?![\w'"]|\s*\??:)/.test(type) || /^[*?]$|[<(|,]\s*[*?]\s*(?=[>),|]|$)/.test(type)) report("any");
            if (/^(?:asserts\s+\w+|\w+\s+is\s)/.test(type)) report("predicate");
          }
        }
      },
    };
  },
};
export default rule;
