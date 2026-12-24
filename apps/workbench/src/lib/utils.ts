import { type ClassValue, clsx } from "clsx"
import { twMerge } from "tailwind-merge"
import { copyAsSelected } from "./clipboard"

/** Extra classes for a component, merged with its own by `cn`. */
export interface ClassOption {
  readonly class?: string | undefined
}

export function cn(...inputs: ReadonlyArray<ClassValue>) {
  return twMerge(clsx(inputs))
}

/** The list with `item` taken out if it was in, and added if not. */
export const toggled = (list: ReadonlyArray<string>, item: string): ReadonlyArray<string> =>
  list.includes(item) ? list.filter((other) => other !== item) : [...list, item]

/**
 * What a component leaves in the browser's history. Whoever goes back to it never hears the answer to what it was
 * sending, so it must not go on waiting for one.
 */
export const notBusy = <M extends { readonly busy: boolean }>(model: M): M => ({ ...model, busy: false })

/** Words as a sentence begins with them. */
export const sentence = (words: string): string => words.charAt(0).toUpperCase() + words.slice(1)

/** Copies, for who does not wait to hear whether it did. */
export const copyText = (text: string): undefined => {
  if (navigator.clipboard) void navigator.clipboard.writeText(text)
  else copyAsSelected(text)
  return undefined
}
