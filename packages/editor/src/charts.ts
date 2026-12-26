import type { CompiledProject, ElementNode, Operation, ProjectSource } from '@onesight/core'
import { getAttribute, readFixtures } from '@onesight/core'
import { everyKnown, type Known, membersOf, type Place, scopeAt } from './data.js'
import { freeName } from './flow.js'
import type { PaletteItem } from './palette.js'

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

/** The one that a chart has now. */
export function chartKey(node: ElementNode): string {
  const [values, of] = [getAttribute(node, 'values')?.value, getAttribute(node, 'of')?.value]
  return values?.kind === 'expression' ? keyOf(values.condition.path.join('.'), of?.kind === 'static' ? of.value : undefined) : ''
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
