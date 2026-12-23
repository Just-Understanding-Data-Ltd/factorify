/**
 * Markdown that somebody else wrote, such as an agent. Nothing in it runs or loads anything: HTML is shown as text, a
 * picture becomes a link to it, and only addresses of the web and mail are links. Its looks are in markdown.css.
 */
import { Option } from "effect";
import type { View } from "effect/ui";
import { type Html, Markdown, MarkdownParser } from "effect/ui/html";
import { CodeBlock } from "@wb/components/shared/code-block";

type Line = ReadonlyArray<Markdown.Inline>;
/** The words of a line and the blocks of a list or a table, as they were drawn. */
type Words<Msg> = Markdown.InlineContent<Msg>;
type Blocks<Msg> = ReadonlyArray<View.Content<Msg>>;

/** The words of a line without the marks around them. */
const wordsOf = (line: Line): string =>
  line
    .map((part) => {
      switch (part._tag) {
        case "Text":
        case "InlineCode":
          return part.value;
        case "Image":
          return part.alt;
        case "HardBreak":
          return " ";
        default:
          return wordsOf(part.content);
      }
    })
    .join("");

const parse = (text: string) => MarkdownParser.parseMarkdownLenient(text, { islands: {} }).document;

const firstWords = (block: Markdown.Block | undefined): string => {
  switch (block?._tag) {
    case "Heading":
    case "Paragraph":
      return wordsOf(block.content);
    case "List":
      return firstWords(block.items[0]?.blocks[0]);
    case "Blockquote":
      return firstWords(block.blocks[0]);
    case "CodeBlock":
      return block.value;
    default:
      return "";
  }
};
/** How a text begins, on one line and without its marks. */
export const openingWords = (text: string): string => firstWords(parse(text).blocks[0]).replace(/\s+/g, " ").trim();

/** An address that leads out of this page and is safe to follow. The rest, such as the path of a file, means nothing here. */
const leadsOut = (url: string) => /^(https?:\/\/|mailto:)/i.test(url);

const outside = <Msg>(h: Html.H<Msg>, url: string, words: Words<Msg>) => h.a.attrs({ href: url, target: "_blank", rel: "noreferrer noopener" }).children(words);

const Link = <Msg>(h: Html.H<Msg>, { url, title, content }: Markdown.Link, said: Words<Msg>) => {
  // A picture in it would be a link in a link.
  const words = content.some(({ _tag }) => _tag === "Image") ? [wordsOf(content)] : said;
  return leadsOut(url) ? outside(h, url, words).attr("title", Option.getOrUndefined(title)) : h.span.attr("title", url).children(words);
};

const Image = <Msg>(h: Html.H<Msg>, { url, alt }: Markdown.Image) => (leadsOut(url) ? outside(h, url, [alt || url]) : h.span.attr("title", url).children(alt || url));

/** The file a block of code is from, as in ```ts title="src/main.ts", or its language. */
const titleOf = ({ language, meta }: Markdown.CodeBlock) => {
  const [, quoted, bare] = /(?:^|\s)(?:title|file(?:name)?)=(?:["']([^"']+)["']|(\S+))/i.exec(Option.getOrElse(meta, () => "")) ?? [];
  return quoted ?? bare ?? Option.getOrElse(language, () => "text");
};

const List = <Msg>(h: Html.H<Msg>, list: Markdown.List, items: Blocks<Msg>) => {
  if (!list.isOrdered) return h.ul.children(items);
  const start = Option.getOrElse(list.startNumber, () => 1);
  // The numbers stand in the margin, which must be as wide as the last one.
  const last = String(start + list.items.length - 1);
  return h.ol.attr("start", start === 1 ? undefined : String(start)).style({ "--digits": String(last.length) }).children(items);
};

const ListItem = <Msg>(h: Html.H<Msg>, { checked }: Markdown.ListItem, blocks: Blocks<Msg>) =>
  Option.isNone(checked)
    ? h.li.children(blocks)
    : h.li.attr("data-task", "").children(h.input.attrs({ type: "checkbox", "aria-label": checked.value ? "Done" : "Open" }).disabled(true).checked(checked.value), blocks);

const Table = <Msg>(h: Html.H<Msg>, _: Markdown.Table, head: View.Content<Msg>, rows: Blocks<Msg>) =>
  h.div.class("markdown-table").children(h.table.children(h.thead.children(head), h.tbody.children(rows)));

const VIEWS = { Link, Image, List, ListItem, Table };

const Written = <Msg>(h: Html.H<Msg>, id: string, text: string, breaks: boolean, live: boolean) =>
  Markdown.view<Msg>(h, parse(text), {
    views: { ...VIEWS, CodeBlock: (_, block, index) => CodeBlock(h, { key: `${id}:code:${index}`, title: titleOf(block), code: block.value }) },
  })
    .class("markdown w-full min-w-0 text-sm leading-relaxed wrap-anywhere text-foreground/90")
    .attrs({ "data-breaks": breaks ? "" : undefined, "data-live": live ? "" : undefined });

/**
 * `id` is the text's own among all of a view. `breaks` keeps each line a line, as somebody who typed it means it. `live`
 * lets new pieces of a text that is still being written appear softly.
 */
export const MarkdownText = <Msg>(
  h: Html.H<Msg>,
  { id, text, breaks = false, live = false }: { readonly id: string; readonly text: string; readonly breaks?: boolean; readonly live?: boolean },
) => h.lazy(Written, id, text, breaks, live);
