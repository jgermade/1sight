import type { CompiledProject, ElementNode, Operation, ProjectSource, Type } from '@onesight/core'
import { isAssignable } from '@onesight/core'
import { type Members, type Place, type Source, broughtTo, kindOfType, membersOf } from './data.js'
import { isRequired, printType } from './flow.js'
import { parseType } from './sections.js'
import { rootOf } from './tree.js'

/* The components of the project that can show some data, by the names and the types of what they take. */

/** Names for the same thing. */
const SAME: readonly (readonly string[])[] = [['href', 'url', 'link'], ['src', 'image', 'img', 'photo', 'picture']]
const plain = (name: string): string => name.replace(/[^A-Za-z0-9]/g, '').toLowerCase()
const isSame = (a: string, b: string): boolean => plain(a) === plain(b) || SAME.some((names) => names.includes(plain(a)) && names.includes(plain(b)))
const isId = (name: string): boolean => /^id$|[a-z]Id$|_id$/.test(name)
/** It is not a loss that they are not shown. */
const UNSEEN = /^(?:id|slug|key|code)$/i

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
}
export type Fit = Omit<Fitting, 'component' | 'isUsed' | 'isEach'>

/** Few pairs of types, asked for every data and component. */
const assignable = new Map<string, boolean>()
function canTake(from: string, to: Type): boolean {
  const key = `${from} > ${printType(to)}`
  if (!assignable.has(key)) assignable.set(key, isAssignable(parseType(from), to))
  return assignable.get(key)!
}

/** How the data of a type goes in a component. */
export function fitOf(project: CompiledProject, types: ReadonlyMap<string, Members>, type: string, component: string, isRepeated: boolean): Fit | undefined {
  const props = project.components.get(component)?.props ?? []
  const ids = props.filter((prop) => isRequired(prop) && isId(prop.name) && printType(prop.type) === 'string')
  const others = props.filter((prop) => isRequired(prop) && !ids.includes(prop))

  // It takes the whole thing: a card with its `user`, or a menu with its links.
  const isNamed = kindOfType(type) === 'object' || type.endsWith('[]') && types.has(type.slice(0, -2))
  const whole = isNamed ? props.find((prop) => printType(prop.type) === type) : undefined
  if (whole && others.every((prop) => prop === whole) && (ids.length === 0 || !isRepeated)) {
    return { given: new Map([[whole.name, '']]), ids: ids.map(({ name }) => name), without: [] }
  }

  const members = Object.entries(types.get(type) ?? {}).map(([name, of]) => ({ name: name.replace('?', ''), of, isOptional: name.endsWith('?') }))
  const given = new Map<string, string>()
  for (const prop of props) {
    const free = members.filter(({ name, of, isOptional }) => ![...given.values()].includes(name) && !(isOptional && isRequired(prop)) && canTake(of, prop.type))
    // The same name first: a thing can have an `url` and a `link`.
    const found = free.find(({ name }) => plain(name) === plain(prop.name)) ?? free.find(({ name }) => isSame(name, prop.name))
    if (found) given.set(prop.name, found.name)
  }
  const lost = ids.filter(({ name }) => !given.has(name))
  if (others.some(({ name }) => !given.has(name)) || (isRepeated && lost.length > 0)) return undefined
  const texts = [...given.values()].filter((name) => !UNSEEN.test(name) && !isId(name) && kindOfType(members.find((one) => one.name === name)!.of) !== 'boolean')
  if (texts.length < 2) return undefined
  const without = members.map(({ name }) => name).filter((name) => !UNSEEN.test(name) && ![...given.values()].includes(name))
  return { given, ids: lost.map(({ name }) => name), without }
}

function* elementsIn(node: ElementNode): Generator<ElementNode> {
  yield node
  for (const child of node.children) if (child.type === 'element') yield* elementsIn(child)
}

/** The components that are in each one. */
const insideOf = ({ components }: ProjectSource): Map<string, Set<string>> =>
  new Map(Object.entries(components).map(([name, { html }]) => [name, new Set([...html.matchAll(/<([a-z]\w*-[\w-]*)/g)].map(([, tag]) => tag!))]))

/** What each component takes in the others: `title` and `description`, of the same thing. The names of the types say less, as each part of the texts has its own. */
function usesIn(source: ProjectSource): Map<string, Map<string, { holder: string; member: string }>[]> {
  const uses = new Map<string, Map<string, { holder: string; member: string }>[]>()
  for (const { html } of Object.values(source.components)) {
    const root = rootOf(html)
    for (const node of root ? elementsIn(root) : []) {
      if (!Object.hasOwn(source.components, node.name)) continue
      const taken = new Map(node.attributes.flatMap(({ name, value }) =>
        (value.kind === 'expression' ? [[name, { holder: value.condition.path.slice(0, -1).join('.'), member: value.condition.path.at(-1)! }] as const] : [])))
      uses.set(node.name, [...uses.get(node.name) ?? [], taken])
    }
  }
  return uses
}
const isTaken = (uses: ReturnType<typeof usesIn>, component: string, { given }: Fit): boolean => (uses.get(component) ?? []).some((taken) => {
  const holders = new Set([...given.keys()].map((prop) => taken.get(prop)?.holder))
  return holders.size === 1 && [...given].every(([prop, member]) => taken.has(prop) && (member === '' || taken.get(prop)!.member === member))
})

export interface Fittings {
  /** What can show a data. */
  readonly whole: (source: Source) => readonly Fitting[]
  /** What shows something that is inside a data: all of it, or as others of the project already do. */
  readonly part: (source: Source, type: string, isRepeated: boolean) => Fitting | undefined
}

/** For each data of a place. It is asked again for each search, and for the ones that are seen. */
export function fittingsAt(place: Place): Fittings {
  const { source, project, component } = place
  const inside = insideOf(source)
  const reaches = (from: string, seen = new Set<string>()): boolean => from === component || [...inside.get(from) ?? []].some((next) => !seen.has(next) && (seen.add(next), reaches(next, seen)))
  let names: string[] | undefined
  let uses: ReturnType<typeof usesIn> | undefined
  const known = new Map<string, readonly Fitting[]>()

  const typesWith = (operations: readonly Operation[]): Map<string, Members> => {
    const types = membersOf(project.types)
    for (const operation of operations) if (operation.op === 'setType' && operation.members) types.set(operation.name, operation.members)
    return types
  }
  const find = (types: ReadonlyMap<string, Members>, type: string, isRepeated: boolean): Fitting[] => {
    names ??= [...project.components].filter(([name, { isView }]) => !isView && !reaches(name)).map(([name]) => name)
    uses ??= usesIn(source)
    const item = type.endsWith('[]') ? type.slice(0, -2) : undefined
    return names.flatMap((name): Fitting[] => {
      const fit = fitOf(project, types, type, name, isRepeated)
      if (fit) return [{ ...fit, component: name, isEach: false, isUsed: isTaken(uses!, name, fit) }]
      // A row or an option is not in a list like this one.
      const isRow = ['tr', 'td', 'th', 'option', 'dt', 'dd'].includes(elementOf(source, name) ?? '')
      const each = item === undefined || isRow ? undefined : fitOf(project, types, item, name, true)
      return each ? [{ ...each, component: name, isEach: true, isUsed: isTaken(uses!, name, each) }] : []
    }).sort((a, b) => Number(b.isUsed) - Number(a.isUsed) || a.without.length - b.without.length || b.given.size - a.given.size)
  }
  const remember = (key: string, found: () => readonly Fitting[]): readonly Fitting[] => {
    if (!known.has(key)) known.set(key, found())
    return known.get(key)!
  }
  const whole = (data: Source): readonly Fitting[] => (data.kind !== 'object' && data.kind !== 'list' ? [] : remember(data.key, () => {
    const brought = broughtTo(place, data).found
    return typeof brought === 'string' ? [] : find(typesWith(brought.ops), brought.type, false).slice(0, MOST)
  }))
  const part = (data: Source, type: string, isRepeated: boolean): Fitting | undefined => remember(JSON.stringify([data.key, type, isRepeated]), () => {
    const brought = broughtTo(place, data).found
    if (typeof brought === 'string') return []
    return find(typesWith(brought.ops), type, isRepeated)
      .filter(({ component, isEach, isUsed, without }) => {
        const isPiece = PIECES.has(elementOf(source, component) ?? '')
        // Next to an item there is no place for the rest.
        return without.length === 0 ? isEach || !isPiece : isUsed && !isPiece
      })
  })[0]
  return { whole, part }
}
/** What only goes in a list or a table. */
const PIECES = new Set(['li', 'tr', 'td', 'th', 'option', 'dt', 'dd'])
const MOST = 3

/** `<section-head title="{hero.title}">`, for the data that is in `path`. */
export function drawFit(place: Pick<Place, 'component'>, { component, given, ids }: Pick<Fitting, 'component' | 'given' | 'ids'>, path: string, events: string): string {
  const own = `${place.component}-${path}`.replace(/([a-z\d])([A-Z])/g, '$1-$2').replace(/[^A-Za-z\d]+/g, '-').toLowerCase()
  const attributes = [
    ...[...given].map(([prop, member]) => ` ${prop}="{${member === '' ? path : `${path}.${member}`}}"`),
    ...ids.map((prop, index) => ` ${prop}="${own}${index === 0 ? '' : `-${index + 1}`}"`),
  ]
  return `<${component}${attributes.join('')}${events}></${component}>`
}

/** Whether a component is already one thing of a list. */
export const isItem = (source: ProjectSource, component: string): boolean => elementOf(source, component) === 'li'
/** By the markup of the component, that is read once. */
const elements = new Map<string, string | undefined>()
function elementOf(source: ProjectSource, component: string): string | undefined {
  const html = source.components[component]?.html ?? ''
  if (!elements.has(html)) {
    const node = rootOf(html)?.children.find(({ type }) => type === 'element')
    // Only the ones of now are of use, and a component changes with each edit.
    if (elements.size > 1000) elements.clear()
    elements.set(html, node?.type === 'element' ? node.name : undefined)
  }
  return elements.get(html)
}
