import type { CompiledProject, ElementNode, Operation, ProjectSource } from '@onesight/core'
import { getAttribute, readFixtures, styleRules } from '@onesight/core'
import { everyKnown, type Known, membersOf, type Place, scopeAt } from './data.js'
import { freeName } from './flow.js'
import type { PaletteItem } from './palette.js'
import { freeClass } from './rules.js'
import { classesOf } from './tree.js'

/* What a `<chart>` can draw: a list of numbers, a number of each thing of a list, or one number alone. */

export interface ChartSource {
  readonly key: string
  readonly label: string
  readonly values: string
  readonly of?: string
  readonly isList: boolean
}

const keyOf = (values: string, of?: string): string => (of === undefined ? values : `${values} ${of}`)

function sourcesIn(known: Iterable<Known>, types: CompiledProject['types']): ChartSource[] {
  const members = membersOf(types)
  return [...known].flatMap(({ path, type, optional }): ChartSource[] => {
    if (type === 'number') return optional ? [] : [{ key: path, label: path, values: path, isList: false }]
    if (type === 'number[]') return [{ key: path, label: path, values: path, isList: true }]
    if (!type.endsWith('[]')) return []
    const inside = everyKnown([{ path: 'item', type: type.slice(0, -2), optional: false, value: undefined }], members)
    return [...inside].filter((one) => one.type === 'number' && !one.optional && one.path !== 'item').map((one) => {
      const of = one.path.slice('item.'.length)
      return { key: keyOf(path, of), label: `${path} · ${of}`, values: path, of, isList: true }
    })
  })
}

export const chartSources = ({ source, project, component, path, example }: Place): ChartSource[] =>
  sourcesIn(everyKnown(scopeAt(project, source.components[component]!.html, component, path, example), membersOf(project.types)), project.types)

/** The numbers of each thing that a chart shows: `web store`. */
export function seriesOf(node: ElementNode): string[] {
  const of = getAttribute(node, 'of')?.value
  return of?.kind === 'static' ? of.value.split(/\s+/).filter(Boolean) : []
}

const valuesOf = (node: ElementNode): string => {
  const values = getAttribute(node, 'values')?.value
  return values?.kind === 'expression' ? values.condition.path.join('.') : ''
}

/** The source that a chart has now. Of several series, the first one. */
export const chartKey = (node: ElementNode): string => keyOf(valuesOf(node), seriesOf(node)[0])

/** What can be written under each place: a text or a number of each thing. */
export function chartTexts(place: Place): string[] {
  const { source, project, component, path, example, node } = place
  const members = membersOf(project.types)
  const list = [...everyKnown(scopeAt(project, source.components[component]!.html, component, path, example), members)].find((one) => one.path === valuesOf(node))
  if (!list?.type.endsWith('[]')) return []
  return [...everyKnown([{ path: 'item', type: list.type.slice(0, -2), optional: false, value: undefined }], members)]
    .filter(({ path, type, optional }) => !optional && path !== 'item' && (type === 'string' || type === 'number' || type.includes("'"))).map(({ path }) => path.slice('item.'.length))
}

/** The class that the shapes of a series have. */
export const classOfSeries = (of: string): string => of.replaceAll('.', '-')

/** The texts of the axes are out of the box of the shapes, so it needs a place for them. */
export function roomForAxes({ source, component, path, node }: Place): Operation[] {
  const { html, css } = source.components[component]!
  const own = classesOf(node)[0]
  if (own !== undefined && styleRules(css).some(({ selector, declarations }) => selector === `.${own}` && declarations.has('padding'))) return []
  const name = own ?? freeClass('chart', html, css)
  return [
    ...own === undefined ? [{ op: 'setAttr', node: path, name: 'class', value: name } as const] : [],
    { op: 'setStyle', selector: `.${name}`, declarations: { 'box-sizing': 'border-box', padding: '8px 8px 28px 44px' } },
  ]
}

/** A new chart, of the data that the component has or of an example that it takes. */
export function chartItem(source: ProjectSource, project: CompiledProject, component: string): PaletteItem {
  const example = readFixtures(source, component).default
  const props = project.components.get(component)?.props ?? []
  const html = source.components[component]?.html ?? ''
  const found = sourcesIn(everyKnown(scopeAt(project, html, component, [], example), membersOf(project.types)), project.types).find(({ isList }) => isList)
  const chart = (values: string, of = ''): string => `<chart kind="area" values="{${values}}"${of && ` of="${of}"`}></chart>`
  if (found) return { label: 'Chart', tag: 'chart', html: chart(found.values, found.of) }
  const name = freeName('values', props.map((prop) => prop.name))
  const before: Operation[] = [{ op: 'addProp', name, type: 'number[]', fixture: [30, 55, 40, 80, 64, 95] }]
  return { label: 'Chart', tag: 'chart', html: chart(name), before }
}
