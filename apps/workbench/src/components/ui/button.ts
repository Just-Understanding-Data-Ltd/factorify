import type { Html } from "effect/ui/html"
import { Button as ButtonPrimitive, type ButtonElement, type ButtonProps } from "effect/ui/kit"
import { cva, type VariantProps } from "class-variance-authority"
import { type ClassOption, cn } from "@wb/lib/utils"

const buttonVariants = cva(
  // `data-disabled` too: a button disabled with `focusableWhenDisabled` has `aria-disabled` instead of `disabled`.
  "focus-visible:border-ring focus-visible:ring-ring/50 aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive dark:aria-invalid:border-destructive/50 rounded-lg border border-transparent bg-clip-padding text-sm font-medium focus-visible:ring-3 aria-invalid:ring-3 active:not-aria-[haspopup]:translate-y-px [&_svg:not([class*='size-'])]:size-4 group/button inline-flex shrink-0 items-center justify-center whitespace-nowrap transition-all outline-none select-none disabled:pointer-events-none disabled:opacity-50 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/80",
        outline: "border-border bg-background hover:bg-muted hover:text-foreground dark:bg-input/30 dark:border-input dark:hover:bg-input/50 aria-expanded:bg-muted aria-expanded:text-foreground",
        secondary: "bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)] aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
        ghost: "hover:bg-muted hover:text-foreground dark:hover:bg-muted/50 aria-expanded:bg-muted aria-expanded:text-foreground",
        destructive: "bg-destructive/10 hover:bg-destructive/20 focus-visible:ring-destructive/20 dark:focus-visible:ring-destructive/40 dark:bg-destructive/20 text-destructive focus-visible:border-destructive/40 dark:hover:bg-destructive/30",
        link: "text-primary underline-offset-4 hover:underline"
      },
      size: {
        default: "h-8 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        xs: "h-6 gap-1 rounded-[min(var(--radius-md),10px)] px-2 text-xs in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-7 gap-1 rounded-[min(var(--radius-md),12px)] px-2.5 text-[0.8rem] in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-9 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        icon: "size-8",
        "icon-xs": "size-6 rounded-[min(var(--radius-md),10px)] in-data-[slot=button-group]:rounded-lg [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-7 rounded-[min(var(--radius-md),12px)] in-data-[slot=button-group]:rounded-lg",
        "icon-lg": "size-9"
      }
    },
    defaultVariants: {
      variant: "default",
      size: "default"
    }
  }
)

/**
 * A button with shadcn/ui's variants and sizes, on the kit's `Button`.
 *
 * `Button(h, { variant: "outline" }).on("click", () => Message.ClickedSave()).children("Save")`
 *
 * One that is disabled while it works has `focusableWhenDisabled`, so that the focus is still on it when that failed.
 * What it says is then given as `onPress`: it takes no `click`.
 */
export const Button = <Msg>(
  h: { readonly button: ButtonElement<Msg> },
  { variant, size, props, onPress, class: className }: VariantProps<typeof buttonVariants> & ClassOption & { readonly props?: ButtonProps | undefined; readonly onPress?: Msg } = {}
): ButtonElement<Msg> =>
  ButtonPrimitive(h, { props, onPress })
    .class(cn(buttonVariants({ variant, size }), className))
    .attr("data-slot", "button")

/** A link that looks like a button, for what leads to another page: it can be opened in a new tab. */
export const ButtonLink = <Msg>(
  h: Html.H<Msg>,
  { href, variant, size, class: className }: VariantProps<typeof buttonVariants> & ClassOption & { readonly href: string }
) => h.a.attrs({ href, "data-slot": "button" }).class(cn(buttonVariants({ variant, size }), className))
