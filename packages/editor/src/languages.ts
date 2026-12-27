import type { ContentReference, DataPath, Node, ProjectContent, ProjectSource } from '@onesight/core'
import type { Offer } from './choices'

/** The words of the first language, for who writes another one. */
export interface Original {
  readonly language: string
  readonly text: string
  /** Nobody has translated it. */
  readonly isPending: boolean
}

export interface PendingText {
  readonly file: string
  readonly key: DataPath
  readonly text: string
}

/** What is chosen to add another one: it is not the code of any. */
export const ADD = '+'

const CODES = [
  'ar', 'bg', 'bn', 'ca', 'cs', 'da', 'de', 'el', 'en', 'es', 'et', 'eu', 'fa', 'fi', 'fr', 'gl', 'he', 'hi', 'hr', 'hu', 'id', 'is', 'it', 'ja', 'ko', 'lt', 'lv', 'ms',
  'nb', 'nl', 'pl', 'pt', 'pt-BR', 'ro', 'ru', 'sk', 'sl', 'sr', 'sv', 'th', 'tr', 'uk', 'ur', 'vi', 'zh-Hans', 'zh-Hant',
]

/** Some browsers do not have these. */
const NAMES: Readonly<Record<string, string>> = { eu: 'Euskara', gl: 'Galego', is: 'Íslenska' }

/** A language as who speaks it writes it. */
export function nameOf(code: string): string {
  if (Object.hasOwn(NAMES, code)) return NAMES[code]!
  try {
    const name = new Intl.DisplayNames([code], { type: 'language' }).of(code) ?? code
    return name[0]!.toLocaleUpperCase(code) + name.slice(1)
  } catch {
    return code
  }
}

/** What is proposed first. */
export const USUAL = ['en', 'es', 'fr', 'de', 'pt']

/** The ones that can be added, by their name. */
export const languagesWithout = (known: readonly string[]): Offer[] =>
  CODES.filter((code) => !known.includes(code)).map((value) => ({ value, label: nameOf(value), detail: value })).sort((a, b) => a.label.localeCompare(b.label))

/** The languages of the project, with how each one is. */
export function offersOf(content: ProjectContent | undefined): Offer[] {
  const { languages = [], pending = {} } = content ?? {}
  const stateOf = (code: string, index: number): string =>
    (index === 0 ? 'base' : pending[code] ? `${pending[code].length} to translate` : '✓')
  return [
    ...languages.map((value, index) => ({ value, label: nameOf(value), detail: stateOf(value, index) })),
    { value: ADD, label: 'Add a language…', icon: 'plus', isApart: true },
  ]
}

export const keyOf = ({ file, key }: ContentReference): string => `${file}#${key.join('.')}`

export function pendingIn(content: ProjectContent | undefined, language: string | undefined): PendingText[] {
  const base = content?.files[content.languages[0] ?? '']
  return (content?.pending?.[language ?? ''] ?? []).map(({ file, key }) => {
    const text = key.reduce<unknown>((value, name) => (value as Record<string, unknown> | undefined)?.[name], base?.[file])
    return { file, key, text: String(text ?? '') }
  })
}

/** Whether a component has some of the texts in its examples. */
export function showsSome(source: ProjectSource, component: string, keys: ReadonlySet<string>): boolean {
  const used = [...(source.components[component]?.fixtures ?? '').matchAll(/"\$content"\s*:\s*"([^"]*)"/g)].map(([, address]) => address!)
  return [...keys].some((key) => used.some((address) => key === address || key.startsWith(`${address}.`) || (!address.includes('#') && key.startsWith(`${address}#`))))
}

const READ = new Set(['alt', 'title', 'placeholder', 'aria-label', 'label'])
const hasLetters = (text: string): boolean => /\p{L}/u.test(text)

/** Whether a node has words that are written in the component, which are the same in every language. */
export function hasWords(node: Node): boolean {
  if (node.type === 'text') return hasLetters(node.value)
  if (node.type !== 'element') return false
  return node.children.some(hasWords) || (node.name !== 'template' && node.attributes.some(({ name, value }) =>
    value.kind === 'static' && READ.has(name) && hasLetters(value.value)))
}
