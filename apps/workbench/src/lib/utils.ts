import { type ClassValue, clsx } from "clsx"
import { twMerge } from "tailwind-merge"

/** Extra classes for a component, merged with its own by `cn`. */
export interface ClassOption {
  readonly class?: string | undefined
}

export function cn(...inputs: ReadonlyArray<ClassValue>) {
  return twMerge(clsx(inputs))
}
