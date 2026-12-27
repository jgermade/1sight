import type { Prop } from './types.js'

/** A component, as it is written and what it takes. */
export interface Shown {
  readonly html: string
  readonly props: readonly Prop[]
}

/** What a component takes, and how the others use it. It is only to give it back. */
export interface Taker {
  readonly component: string
}

/** How a component shows some data. */
export interface Fitting {
  readonly component: string
  /** What each prop takes: something in the data, or all of it if it is empty. */
  readonly given: ReadonlyMap<string, string>
  /** The props that need an `id` of their own. */
  readonly ids: readonly string[]
  /** What the data has, and the component does not show. */
  readonly without: readonly string[]
  /** Whether it is for each thing of the list. */
  readonly isEach: boolean
  /** Whether it already takes data like this in the project. */
  readonly isUsed: boolean
  /** Whether it is a `<li>`. */
  readonly isItem: boolean
  /** Whether it only goes in a list or a table. */
  readonly isPiece: boolean
}
