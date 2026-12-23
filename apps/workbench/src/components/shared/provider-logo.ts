import { infoForProtocol, PROVIDER_CATALOG } from "@factorify/provider-registry/catalog";
import type { Html } from "effect/ui/html";
import { Icon } from "@wb/lib/icon";
import { PROVIDER_LOGOS } from "@wb/lib/provider-logos";
import { type ClassOption, cn } from "@wb/lib/utils";

/** Antigravity's mark is painted in four colours that run into each other, which one `fill` cannot do. */
const PAINTED: Readonly<Record<string, string>> = {
  agy: "radial-gradient(circle at 50% 108%, #3186ff 52%, transparent 78%), linear-gradient(90deg, #00b95c 18%, #fbbc04 48%, #fc413d 82%)",
};

const asImage = (path: string, viewBox: string) =>
  `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}"><path d="${path}"/></svg>`)}")`;

/** "T3 Code" is T3, "Team Claude" is TC and "openrouter" is O. */
export const initialsOf = (name: string): string => {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const [first = "?"] = words;
  return (first.length <= 3 ? first : words.slice(0, 2).map((word) => word.slice(0, 1)).join("")).toUpperCase();
};

/**
 * The mark of an agent, so that it is known at a glance: by the protocol it speaks or the id of its provider. Its
 * name is always written beside it, so it is left out for a screen reader. `class` gives its size.
 */
export const ProviderLogo = <Msg>(
  h: Html.H<Msg>,
  provider: { readonly protocol: string; readonly name?: string | undefined },
  options: ClassOption = {},
) => {
  const info = infoForProtocol(provider.protocol) ?? PROVIDER_CATALOG.find(({ id }) => id === provider.protocol);
  const logo = PROVIDER_LOGOS[info?.id ?? ""];
  const size = cn("size-4 shrink-0", options.class);
  const colours = PAINTED[info?.id ?? ""];
  const shape = logo?.nodes[0]?.[1]["d"];
  if (logo && colours && shape) {
    const mask = `${asImage(shape, logo.viewBox)} center / contain no-repeat`;
    return h.span.class(cn("inline-block", size)).attrs({ "aria-hidden": "true", "data-provider-logo": info?.id ?? "" }).style({ background: colours, mask });
  }
  if (logo) return Icon(h, logo, { class: size }).attr("data-provider-logo", info?.id ?? "");
  return h.span
    .class(cn("inline-flex items-center justify-center rounded-[28%] bg-foreground/10 text-[0.5rem] leading-none font-semibold text-foreground/80", size))
    .attrs({ "aria-hidden": "true", "data-provider-logo": "initials" })
    .children(initialsOf(provider.name ?? info?.displayName ?? provider.protocol));
};

/** The mark on a tile of its own, for the head of a page or a row. Initials have the tile for their ground. */
export const ProviderTile = <Msg>(h: Html.H<Msg>, provider: Parameters<typeof ProviderLogo>[1], options: { readonly large?: boolean } = {}) =>
  h.span
    .class(cn("inline-flex shrink-0 items-center justify-center rounded-lg bg-foreground/[0.06] ring-1 ring-border", options.large ? "size-11 rounded-xl" : "size-8"))
    .children(ProviderLogo(h, provider, { class: cn("bg-transparent", options.large ? "size-6 text-base" : "size-[1.125rem] text-xs") }));
