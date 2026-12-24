import { type ClassValue, clsx } from "clsx"
import { Effect } from "effect"
import { twMerge } from "tailwind-merge"
import { copies } from "./clipboard"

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

/** Copies, for who does not wait to hear whether it did. */
export const copyText = (text: string): undefined => {
  Effect.runFork(copies(text))
  return undefined
}
