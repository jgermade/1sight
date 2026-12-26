import type { Node, Operation, StyleRule } from '@onesight/core'
import { styleRules, widthLimit } from '@onesight/core'
import { splitArguments } from './fluid'
import { classesOf } from './tree'

/** A rule that exists, or one that a change would create. */
export type Target = Pick<StyleRule, 'selector' | 'media'>

export const keyOf = ({ selector, media }: Target): string => (media === undefined ? selector : `${selector}${DIVIDER}${media}`)

const DIVIDER = '  @media '
function targetOf(key: string): Target {
  const [selector, media] = key.split(DIVIDER)
  return { selector: selector!, ...(media !== undefined && { media }) }
}

/** The query for what is changed at a width: a step that the component already has, or a usual one. */
export function queryFor(css: string, width: number): string {
  const [usual, widest] = width < 768 ? [767, 767] : [1023, 1199]
  const queries = styleRules(css).flatMap(({ media }) => {
    if (media === undefined) return []
    const from = /^\(\s*(?:min-width\s*:|width\s*>=)\s*(\d+)px\s*\)$/.exec(media.trim())?.[1]
    const limit = from === undefined ? widthLimit(media) : Number(from) - 1
    return limit !== undefined && limit >= width && limit <= widest ? [{ limit, media: from === undefined ? media : `(max-width: ${limit}px)` }] : []
  })
  return queries.reduce<(typeof queries)[number] | undefined>((best, query) => (best && best.limit >= query.limit ? best : query), undefined)?.media
    ?? `(max-width: ${usual}px)`
}

/** Selector for a first rule of its own. */
export function ownSelector(node: Node & { type: 'element' }, root: Node | undefined): string {
  const own = classesOf(node)[0]
  if (own) return `.${own}`
  const rootClass = classesOf(root)[0]
  // It is one in the page.
  const tag = node.name === 'chart' ? 'svg' : node.name
  return node === root || !rootClass ? tag : `.${rootClass} ${tag}`
}

/** How strong a selector is. Close enough for the selectors of one component. */
function weightOf(selector: string): number {
  const text = selector.replace(/:where\([^)]*\)/g, '')
  const count = (pattern: RegExp): number => text.match(pattern)?.length ?? 0
  const tags = count(/(?:^|[\s>+~(])[a-z][\w-]*|::[\w-]+/gi)
  return count(/#[\w-]+/g) * 10_000 + count(/\.[\w-]+|\[[^\]]*\]|(?<!:):(?!:|not|is|has|where)[\w-]+/g) * 100 + tags
}

/** The boxes that a style can add to an element. */
export type Pseudo = '::before' | '::after'

/** A selector for the element that has the box of another one. */
export const withoutPseudo = (selector: string): string => selector.replace(/::(?:before|after)/g, '')

/** Whether a selector is for a box of an element. */
function matchesPseudo(element: Element, selector: string, pseudo: Pseudo): boolean {
  return (splitArguments(selector) ?? []).some((part) => {
    if (!part.endsWith(pseudo)) return false
    const own = part.slice(0, -pseudo.length)
    return element.matches(own === '' || /[\s>+~]$/.test(own) ? `${own}*` : own)
  })
}

/** The rules that apply to an element, or to a box of it, now, from the weakest to the one that wins. */
export function activeRules(css: string, element: Element, pseudo?: Pseudo): StyleRule[] {
  const view = element.ownerDocument.defaultView!
  const isActive = ({ selector, media }: StyleRule): boolean => {
    try {
      return (pseudo ? matchesPseudo(element, selector, pseudo) : element.matches(selector)) && (media === undefined || view.matchMedia(media).matches)
    } catch {
      return false
    }
  }
  // The sort is stable: of two equal ones, the last wins.
  return styleRules(css).filter(isActive).sort((a, b) => weightOf(a.selector) - weightOf(b.selector))
}

/** Names for the first class of an element. */
const CLASS_NAMES: Readonly<Record<string, string>> = {
  div: 'box', p: 'text', h1: 'title', h2: 'title', h3: 'title', a: 'link', img: 'image', ul: 'list', ol: 'list', li: 'item',
}

/** A class that nothing else in the component has. */
export function freeClass(name: string, html: string, css: string): string {
  const base = CLASS_NAMES[name] ?? name
  const used = new Set([...css.matchAll(/\.([\w-]+)/g)].map(([, found]) => found))
  for (const [, names] of html.matchAll(/\sclass="([^"]*)"/g)) names!.split(/\s+/).forEach((found) => used.add(found))
  let free = base
  for (let number = 2; used.has(free); number++) free = `${base}-${number}`
  return free
}

/** What a value is changed on, and the rule that the user chose for it in the panel. */
export interface Styled {
  readonly css: string
  readonly element: Element
  readonly node: Node & { type: 'element' }
  readonly root: Node | undefined
  readonly rule: string | undefined
  /** Query for the changes, if they are not for every width. */
  readonly media: string | undefined
  /** The box of the element that is changed, if it is not the element. */
  readonly pseudo?: Pseudo | undefined
}

/** Where to write a value: in the rule that gives it now, unless the user chose another. */
export function ruleGiving(
  { css, element, node, root, rule, media, pseudo }: Styled, gives: (declarations: StyleRule['declarations']) => boolean,
): { readonly target: Target; readonly declarations: StyleRule['declarations'] } {
  const rules = activeRules(css, element, pseudo)
  const wanted = rule === undefined || !pseudo ? rule : keyOf(boxOf(targetOf(rule), pseudo))
  const own = ownSelector(node, root) + (pseudo ?? '')
  const plain = rules.findLast(({ selector, media }) => media === undefined && !/[[:]/.test(withoutPseudo(selector)))
  // Chosen, but it has no declarations yet.
  if (wanted !== undefined && !styleRules(css).some((candidate) => keyOf(candidate) === wanted) && element.matches(withoutPseudo(targetOf(wanted).selector))) {
    return { target: targetOf(wanted), declarations: new Map() }
  }
  const chosen = rules.find((candidate) => keyOf(candidate) === wanted)
  const found = chosen ?? rules.findLast(({ declarations }) => gives(declarations)) ?? plain
  const isNarrow = found?.media !== undefined && media !== undefined && (widthLimit(found.media) ?? Infinity) <= (widthLimit(media) ?? 0)
  if (media !== undefined && !chosen && !isNarrow) {
    // The same selector, so that it wins over that rule at this width.
    const target = { selector: found?.selector ?? own, media }
    return { target, declarations: rules.findLast((candidate) => keyOf(candidate) === keyOf(target))?.declarations ?? new Map() }
  }
  return { target: found ?? { selector: own }, declarations: found?.declarations ?? new Map() }
}

/** The same rule, for a box of the element. */
const boxOf = ({ selector, media }: Target, pseudo: Pseudo): Target =>
  ({ selector: (splitArguments(selector) ?? [selector]).map((part) => (/::[\w-]+$/.test(part) ? part : part + pseudo)).join(', '), ...(media !== undefined && { media }) })

/** Each `name { … }` of a text, without what is between them. `undefined` if a brace is missing. */
function blocksIn(css: string): { name: string; body: string }[] | undefined {
  const blocks: { name: string; body: string }[] = []
  let [depth, start, name] = [0, 0, '']
  for (const { 0: found, index } of css.matchAll(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[{}]/g)) {
    if (found === '{' && depth++ === 0) {
      name = css.slice(start, index).replace(/\s+/g, ' ').trim()
      start = index + 1
    } else if (found === '}') {
      if (--depth < 0) return undefined
      if (depth > 0) continue
      blocks.push({ name, body: css.slice(start, index) })
      start = index + 1
    }
  }
  return depth === 0 && css.slice(start).trim() === '' ? blocks : undefined
}

/**
 * Whole rules, one or many, as another site has them, with their `@media` and `@keyframes`. What is written twice is
 * changed twice, as the browser does. A string is what cannot be saved: nothing is lost without saying so.
 */
export function pastedRules(text: string): Operation[] | string {
  const blocks = blocksIn(text.replace(/\/\*[^]*?\*\//g, ''))
  if (!blocks || blocks.length === 0) return text.trim()
  const operations: Operation[] = []
  const declarationsOf = (body: string): Record<string, string> => Object.fromEntries(styleRules(`x { ${body} }`)[0]?.declarations ?? [])
  const add = ({ name, body }: { name: string; body: string }, media?: string): string | undefined => {
    const inside = /^@media\s+(.+)$/.exec(name)?.[1]
    const animation = /^@keyframes\s+([\w-]+)$/.exec(name)?.[1]
    if (animation !== undefined && media === undefined) {
      const frames = blocksIn(body)
      if (!frames || frames.length === 0) return name
      operations.push({ op: 'setKeyframes', name: animation, frames: Object.fromEntries(frames.map((frame) => [frame.name, declarationsOf(frame.body)])) })
      return undefined
    }
    if (inside !== undefined && media === undefined) {
      const rules = blocksIn(body)
      return rules ? rules.map((rule) => add(rule, inside)).find((wrong) => wrong !== undefined) : name
    }
    // `@supports`, or rules inside others.
    if (name === '' || name.startsWith('@') || body.includes('{')) return name || text.trim()
    const declarations = declarationsOf(body)
    if (Object.keys(declarations).length > 0) operations.push({ op: 'setStyle', selector: name, ...(media !== undefined && { media }), declarations })
    return undefined
  }
  try {
    return blocks.map((block) => add(block)).find((wrong) => wrong !== undefined) ?? operations
  } catch {
    return text.trim()
  }
}
