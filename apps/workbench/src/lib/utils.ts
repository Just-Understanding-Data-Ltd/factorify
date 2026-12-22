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
