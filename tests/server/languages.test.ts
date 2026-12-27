import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createServer, loadProject, startHttp, type RunningServer } from './rust.js'

/* A design whose texts go to the files of the site, and from there to other languages. */

const CARD = `<template component="plan-card" props="name: string">
  <article>
    <h2>{name}</h2>
    <p>Everything you <em>really</em> need</p>
    <img src="/plan.png" alt="A cup">
  </article>
</template>
`
const HOME = `<template view="home" props="">
  <main>
    <h1>Our plans</h1>
    <plan-card name="Basic"></plan-card>
    <plan-card name="Pro"></plan-card>
  </main>
</template>
`
let directory: string
let client: Client
let server: RunningServer | undefined

const write = async (path: string, text: string): Promise<void> => {
  await mkdir(dirname(join(directory, path)), { recursive: true })
  await writeFile(join(directory, path), text)
}
const read = (path: string): Promise<string> => readFile(join(directory, path), 'utf8')
async function call(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; failed: boolean }> {
  const { content, isError } = await client.callTool({ name, arguments: args })
  return { text: (content as { text: string }[]).map(({ text }) => text).join('\n'), failed: isError === true }
}
const revision = async (component: string): Promise<string> => /revision: (\w+)/.exec((await call('read_component', { component })).text)![1]!
const props = async (component: string): Promise<unknown> => JSON.parse(await read(`${component}/${component}.fixtures.json`)).default.props

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'onesight-languages-'))
  await write('plan-card/plan-card.html', CARD)
  await write('plan-card/plan-card.fixtures.json', '{ "default": { "props": { "name": "Basic" } } }')
  await write('home/home.html', HOME.replace(' props=""', ''))
  await write('home/home.fixtures.json', '{ "default": { "props": {} } }')
  await write('views.json', '{ "start": "home", "views": { "home": { "title": "Plans" } } }')
  const [near, far] = InMemoryTransport.createLinkedPair()
  client = new Client({ name: 'test', version: '0.0.0' })
  await Promise.all([createServer(directory).connect(far), client.connect(near)])
})
afterEach(async () => {
  await client.close()
  await server?.close()
  server = undefined
  await rm(directory, { recursive: true })
})

it('takes the texts out of a component, and gives them from all that use it', async () => {
  expect((await call('make_translatable', { component: 'home', revision: await revision('home') })).text).toContain('no languages yet')
  expect((await call('add_language', { language: 'es' })).text).toContain('the language that the texts are in now')
  expect((await call('add_language', { language: 'es', base: 'en' })).failed).toBe(false)
  expect(JSON.parse(await read('onesight.json'))).toEqual({ content: { path: 'texts/{language}', languages: ['en', 'es'] } })
  expect((await call('add_language', { language: 'ES' })).text).toContain('already')
  expect((await call('add_language', { language: '../x' })).text).toContain('not the code')

  expect(await call('make_translatable', { component: 'plan-card', revision: await revision('plan-card') })).toMatchObject({ failed: false })
  expect(await read('plan-card/plan-card.html')).toContain('<p>{everythingYou} <em>{really}</em> {need}</p>')
  expect(await read('plan-card/plan-card.html')).toContain('alt="{aCup}"')
  expect(await read('texts/en/plan-card.yml')).toBe('everythingYou: Everything you\nreally: really\nneed: need\naCup: A cup\n')
  expect(await read('home/home.html')).toMatch(/<plan-card name="Pro" everythingYou="\{everythingYou\}" really="\{really\}"/)
  expect(await props('home')).toMatchObject({ need: { $content: 'plan-card.yml#need' } })

  // Only the ones of a node, and the texts that it gives to others.
  expect((await call('make_translatable', { component: 'home', revision: await revision('home'), node: [0, 2] })).failed).toBe(false)
  expect(await read('home/home.html')).toMatch(/<h1>Our plans<\/h1>\s*<plan-card name="Basic"[^>]*>.*\s*<plan-card name="\{pro\}"/)
  expect(await read('texts/en/home.yml')).toBe('pro: Pro\n')
  expect((await call('make_translatable', { component: 'home', revision: await revision('home'), node: [0, 2] })).text).toContain('no text')
})

it('shows what is not translated in the first language, and has it translated in one call', async () => {
  await write('onesight.json', JSON.stringify({ content: { path: 'texts/{language}', languages: ['en', 'es'] } }))
  await write('texts/en/home.yml', '# The home page\ntitle: Hello\ncount: 3\nplans:\n- id: basic\n  name: Basic\n  image: /basic.png\n  isNew: true\n- id: pro\n  name: "Pro: all"\n  note: Soon\n')
  await write('texts/es/home.yml', 'title: Hola # hecho\n')
  expect((await loadProject(directory)).content!.files.es).toEqual({
    'home.yml': { title: 'Hola', count: 3, plans: [{ id: 'basic', name: 'Basic', image: '/basic.png', isNew: true }, { id: 'pro', name: 'Pro: all', note: 'Soon' }] },
  })
  expect((await call('list_components')).text).toContain('Not translated to es: 3')
  const pending = (await call('read_pending', { language: 'es' })).text.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line))
  expect(pending.map(({ key, en }) => [key, en])).toEqual([['plans.0.name', 'Basic'], ['plans.1.name', 'Pro: all'], ['plans.1.note', 'Soon']])

  expect((await call('translate', { language: 'es', texts: [{ file: 'home.yml', key: 'title', value: 'x' }] })).text).toContain('not pending')
  expect((await call('translate', { language: 'en', texts: [{ file: 'home.yml', key: 'title', value: 'x' }] })).failed).toBe(true)
  expect((await call('translate', { language: 'es', texts: [{ file: 'home.yml', key: 'plans.1.name', value: 'Pro: todo' }] })).failed).toBe(false)
  // What follows is empty until somebody writes it.
  expect(await read('texts/es/home.yml')).toBe(
    "title: Hola # hecho\nplans:\n  - id: basic\n    name:\n    image: /basic.png\n    isNew: true\n  - id: pro\n    name: 'Pro: todo'\n    note:\n",
  )
  const rest = pending.filter(({ key }) => key !== 'plans.1.name').map(({ file, key, en }) => ({ file, key, value: `${en}, no` }))
  expect((await call('translate', { language: 'es', texts: rest })).failed).toBe(false)
  expect(await read('texts/es/home.yml')).toContain('name: Basic, no\n')
  expect((await call('read_pending', { language: 'es' })).text).toBe('Nothing is pending.')
  expect((await loadProject(directory)).content!.pending).toEqual({})
})

it('adds a language with the addresses of the first one, and undoes it', async () => {
  await write('onesight.json', '{\n  "content": { "path": "texts/{language}", "languages": ["en", "es"] },\n  "site": {}\n}\n'.replace(',\n  "site": {}', ''))
  await write('texts/en/home.yml', 'title: Hello\nitems:\n- a\n- b\n')
  await write('views.json', '{ "start": "home", "views": { "home": { "title": { "$content": "home.yml#title" }, "path": { "en": "/plans", "es": "/planes" } } } }')
  server = await startHttp(directory, { port: 0, editorDirectory: directory, scripts: directory })
  const post = async (path: string, body: unknown): Promise<{ error?: string; project: { content: { pending: Record<string, unknown[]>; files: Record<string, Record<string, unknown>> } } }> =>
    (await fetch(`${server!.url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json()
  const before = [await read('onesight.json'), await read('views.json')]
  const added = await post('api/language', { language: 'fr' })
  expect(added.error).toBeUndefined()
  expect(added.project.content.pending.fr).toEqual([{ file: 'home.yml', key: ['title'] }, { file: 'home.yml', key: ['items', '0'] }, { file: 'home.yml', key: ['items', '1'] }])
  expect(JSON.parse(await read('views.json')).views.home.path).toEqual({ en: '/plans', es: '/planes', fr: '/plans' })

  // The original can be the translation too, and a list that is not there follows the first one.
  const change = { file: 'home.yml', key: ['title'], before: 'Hello' }
  expect((await post('api/text', { component: 'home', changes: [{ ...change, language: 'fr', value: 'Hello' }] })).project.content.pending.fr).toHaveLength(2)
  expect(await read('texts/fr/home.yml')).toBe('title: Hello\n')
  expect((await post('api/item', { component: 'home', file: 'home.yml', key: ['items'], count: 2, change: { kind: 'remove', index: 0 } })).error).toBeUndefined()
  expect(await read('texts/fr/home.yml')).toBe('title: Hello\n')
  // As an image that is the same in all of them.
  await post('api/text', { component: 'home', changes: ['en', 'es'].map((language) => ({ ...change, language, value: 'Hi' })) })
  await expect(read('texts/es/home.yml')).rejects.toThrow()

  for (let step = 0; step < 4; step++) await post('api/undo', {})
  expect([await read('onesight.json'), await read('views.json')]).toEqual(before)
  await expect(read('texts/fr/home.yml')).rejects.toThrow()
})
