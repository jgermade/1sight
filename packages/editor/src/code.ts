/* The code of a view, which runs in the browser and is kept with the design. */

import type { CompiledProject } from '@onesight/core'
import { settingsOf } from './flow'

/** How it can begin: with a place for each event that the design does nothing with. */
export function firstCode(project: CompiledProject, view: string): string {
  const { on = {} } = settingsOf(project, view)
  const events = [...project.components.get(view)?.events ?? []].filter(([name]) => !Object.hasOwn(on, name))
  const handlers = events.map(([name, value]) => `  ${name}: async (${value ? 'value, ' : ''}{ form, state, set, language }) => {\n    \n  },\n`)
  return `import type { Handlers } from './${view}.types'\n\nexport const on: Handlers = {\n${handlers.join('')}}\n`
}
