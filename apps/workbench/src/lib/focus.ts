import { Component, type Renderer } from "effect/ui";
import { HtmlCommand } from "effect/ui/html";

/** How what has the focus looks, where a ring around it would be cut off. */
export const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";

/** Puts the focus on something, for who does not wait to hear whether it was there. */
export const focusOn = <N extends HTMLElement>(ref: Renderer.Ref<N>) => HtmlCommand.focus(ref, () => Component.noop);
