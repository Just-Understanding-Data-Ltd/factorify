import type { Html } from "effect/ui/html";
import { CopyButton } from "@wb/components/shared/copy-button";

/** Code or other text of a machine: what it is over it, and a button that copies it. Long lines wrap. */
export const CodeBlock = <Msg>(h: Html.H<Msg>, { key, title, code }: { /** Its own among all that a view copies. */ readonly key: string; readonly title: string; readonly code: string }) =>
  h.div
    .class("overflow-hidden rounded-lg bg-input/25 text-start leading-snug")
    .attrs({ dir: "ltr", "data-code-block": "" })
    .children(
      h.div.class("flex items-center justify-between gap-2 pt-1.5 pr-1.5 pl-3 text-foreground/70 select-none").children(
        h.span.class("min-w-0 truncate font-mono text-[0.6875rem]").attr("data-code-title", "").children(title),
        CopyButton(h, { key, props: { text: code, label: "Copy code" } }),
      ),
      h.pre.class("max-w-full overflow-x-auto px-3.5 pt-1.5 pb-3 font-mono text-[0.8125rem] whitespace-pre-wrap wrap-anywhere").children(h.code.children(code)),
    );
