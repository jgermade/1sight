/* The editor of VS Code, with TypeScript and no other language. It is a file apart, which is loaded when there is code to write. */

import * as monaco from 'monaco-editor/editor/editor.api.js'
// Its TypeScript takes all the features with this, but only when somebody writes. An editor that is made after that would lack their services.
import 'monaco-editor/internal/common/workers.js'
import 'monaco-editor/features/codicon/register.js'
import 'monaco-editor/languages/definitions/typescript/register.js'
import { ModuleKind, ModuleResolutionKind, ScriptTarget, typescriptDefaults } from 'monaco-editor/languages/features/typescript/register.js'
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'
import TypeScriptWorker from 'monaco-editor/language/typescript/ts.worker.js?worker'
import type { CodeField } from './code'

self.MonacoEnvironment = { getWorker: (_, label) => (label === 'typescript' ? new TypeScriptWorker() : new EditorWorker()) }

typescriptDefaults.setCompilerOptions({
  target: ScriptTarget.ESNext, module: ModuleKind.ESNext, moduleResolution: ModuleResolutionKind.NodeJs, strict: true, noEmit: true, allowNonTsExtensions: true,
})
/** What Astro adds. */
const ENVIRONMENT = 'interface ImportMeta { readonly env: { readonly DEV: boolean; readonly PROD: boolean; readonly [name: string]: any } }'

const isDark = matchMedia('(prefers-color-scheme: dark)')
const setTheme = (): void => monaco.editor.setTheme(isDark.matches ? 'vs-dark' : 'vs')
isDark.addEventListener('change', setTheme)

/** `types` has the files that the code imports, by their path from the design. */
export function codeField(field: HTMLTextAreaElement, view: string, types: Readonly<Record<string, string>>): CodeField {
  const place = field.parentElement!.querySelector<HTMLElement>('.editor')!
  const isKnown = Object.keys(types).length > 0
  typescriptDefaults.setExtraLibs([
    { content: ENVIRONMENT, filePath: 'file:///environment.d.ts' },
    ...Object.entries(types).map(([path, content]) => ({ content, filePath: `file:///${path}` })),
  ])
  // Without the types, everything would look wrong.
  typescriptDefaults.setDiagnosticsOptions({ noSemanticValidation: !isKnown })
  const hadFocus = document.activeElement === field
  const { selectionStart, selectionEnd } = field
  const model = monaco.editor.createModel(field.value, 'typescript', monaco.Uri.parse(`file:///${view}/${view}.client.ts`))
  model.updateOptions({ tabSize: 2, insertSpaces: true })
  setTheme()
  field.hidden = true
  place.hidden = false
  const editor = monaco.editor.create(place, {
    model, ariaLabel: field.getAttribute('aria-label') ?? '', automaticLayout: true, contextmenu: false, minimap: { enabled: false }, scrollBeyondLastLine: false,
    fontSize: 13, lineNumbersMinChars: 3, padding: { top: 10, bottom: 10 }, overviewRulerLanes: 0, tabSize: 2,
  })
  model.onDidChangeContent(() => { field.value = model.getValue() })
  editor.setSelection(monaco.Range.fromPositions(model.getPositionAt(selectionStart), model.getPositionAt(selectionEnd)))
  if (hadFocus) editor.focus()
  return {
    dispose: () => {
      editor.dispose()
      model.dispose()
    },
  }
}
