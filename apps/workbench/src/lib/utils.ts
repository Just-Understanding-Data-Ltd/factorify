import { type ClassValue, clsx } from "clsx"
import { twMerge } from "tailwind-merge"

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

/** Words as a sentence begins with them. */
export const sentence = (words: string): string => words.charAt(0).toUpperCase() + words.slice(1)

/** Does nothing on a page opened over plain http, where the browser offers no clipboard. */
export const copyText = (text: string): undefined => {
  if (navigator.clipboard) void navigator.clipboard.writeText(text)
  return undefined
}
