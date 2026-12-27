/* What a `PickOne` offers. */
import type { IconName } from './icons'

export interface Offer {
  readonly value: string
  /** What is read in it. Without one, its value. */
  readonly label?: string
  /** Something more about it, in gray. */
  readonly detail?: string | undefined
  readonly icon?: IconName
  /** The title above it, and above the next ones with the same. */
  readonly group?: string
  readonly isDisabled?: boolean
  /** With a line before it. */
  readonly isApart?: boolean
}

export const picks = (values: readonly string[]): Offer[] => values.map((value) => ({ value }))

/** The titles, in order. */
export const titlesOf = (options: readonly Offer[]): string[] => [...new Set(options.flatMap(({ group }) => group ?? []))]
