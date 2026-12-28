import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { compileProject } from '@onesight/core'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildPages } from '../../packages/render/build-page.js'
import { createServer, loadProject } from './rust.js'

const examples = fileURLToPath(new URL('../../examples', import.meta.url))
const page = fileURLToPath(new URL('../../.tmp/server-page/', import.meta.url))
let directory: string
let client: Client

beforeAll(() => buildPages(page))

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'onesight-'))
  await cp(examples, directory, { recursive: true })
  client = await connect()
})

async function connect(output?: string): Promise<Client> {
  const [near, far] = InMemoryTransport.createLinkedPair()
  const connected = new Client({ name: 'test', version: '0.0.0' })
  await Promise.all([createServer(directory, { output, scripts: page }).connect(far), connected.connect(near)])
  return connected
}

afterEach(async () => {
  await client.close()
  await rm(directory, { recursive: true })
})

async function call(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; failed: boolean }> {
  const result = await client.callTool({ name, arguments: args })
  const content = result.content as { type: string; text: string }[]
  return { text: content.map(({ text }) => text).join(''), failed: result.isError === true }
}

const revision = (text: string): string => /revision: (\w+)/.exec(text)![1]!
const read = (path: string): Promise<string> => readFile(join(directory, path), 'utf8')

describe('MCP server', () => {
  it('offers its tools and explains the format', async () => {
    const { tools } = await client.listTools()
    expect(tools.map(({ name }) => name)).toEqual(['list_components', 'read_component', 'apply_ops', 'read_content', 'set_content', 'read_pending', 'translate', 'add_language', 'make_translatable', 'set_values', 'screenshot', 'show_images', 'add_file', 'check_accessibility', 'read_site', 'set_font', 'set_margin', 'read_exports', 'set_export', 'export'])
    expect(client.getInstructions()).toContain('<template each=')
  })

  it('makes views, and connects them', async () => {
    const none: string = (await call('list_components')).text
    expect(none).not.toContain('--- views ---')
    const { text, failed } = await call('apply_ops', { component: 'team', ops: [
      { op: 'create', view: true, html: '<main><button type="button" on-click="open()">Open</button></main>' },
      { op: 'setView', settings: { title: 'Team', on: { open: { go: 'team' } } } },
      { op: 'setStart' },
    ] })
    expect(failed, text).toBe(false)
    expect(text).toContain('Saved: views.json, team/team.html, team/team.css, team/team.fixtures.json')
    const listed = (await call('list_components')).text
    expect(listed).toContain('--- views ---\nteam\n  props: none')
    expect(listed).toContain('"start": "team"')
    expect(listed).toContain('--- map of the views ---\nteam (/): goes to team (with open)')
    const wrong = await call('apply_ops', { component: 'team', revision: revision(text), ops: [{ op: 'setView', settings: { on: { open: { go: 'none' } } } }] })
    expect(wrong.text).toContain('there is no view "none"')
  })

  it('writes the code of a view, which goes with it', async () => {
    const code = "import type { Handlers } from './ask-us.types'\n\nexport const on: Handlers = { send: ({ set }) => set({}) }"
    const made = await call('apply_ops', { component: 'ask-us', ops: [
      { op: 'create', view: true, html: '<form on-submit="send()"><button>Send</button></form>' },
      { op: 'setCode', code },
    ] })
    expect(made.failed, made.text).toBe(false)
    expect(made.text).toContain(`--- ask-us.client.ts ---\n${code}`)
    expect(await read('ask-us/ask-us.client.ts')).toBe(`${code}\n`)
    const other = await call('apply_ops', { component: 'ask-us', revision: revision(made.text), ops: [{ op: 'setCode', code: `${code}\n// More` }] })
    expect(revision(other.text)).not.toBe(revision(made.text))
    const gone = await call('apply_ops', { component: 'ask-us', revision: revision(other.text), ops: [{ op: 'setCode', code: null }] })
    expect(gone.text).not.toContain('client.ts ---')
    await expect(read('ask-us/ask-us.client.ts')).rejects.toThrow()
    const list = await call('read_component', { name: 'user-list', component: 'user-list' })
    const wrong = await call('apply_ops', { component: 'user-list', revision: revision(list.text), ops: [{ op: 'setCode', code }] })
    expect(wrong.text).toContain('There is no view "user-list"')
  })

  it('lists components with types and tokens', async () => {
    const { text } = await call('list_components')
    expect(text).toContain("app-button\n  props: variant: 'primary' | 'secondary' = 'primary'; size:")
    expect(text).toContain('events: select(string)')
    expect(text).toContain('export interface User')
    expect(text).toContain('--color-accent')
    expect(text).not.toContain('--- errors ---')
  })

  it('reads a component with the path of each node', async () => {
    const { text } = await call('read_component', { component: 'user-list' })
    expect(text).toContain(await read('user-list/user-list.html').then((html) => html.trimEnd()))
    expect(text).toContain('0.1.0.0.0  <button type="button" on-click="select(user.id)">')
    expect((await call('read_component', { component: 'nope' })).text).toContain('There are: app-button, invoice-table')
  })

  it('creates a component and then changes it', async () => {
    const created = await call('apply_ops', {
      component: 'user-card',
      ops: [
        { op: 'create', html: '<article class="card"><h3>{user.name}</h3></article>' },
        { op: 'addProp', name: 'user', type: 'User', fixture: { id: 'u1', name: 'Ada', email: 'a@example.com' } },
      ],
    })
    expect(created).toMatchObject({ failed: false })
    const changed = await call('apply_ops', {
      component: 'user-card',
      revision: revision(created.text),
      ops: [{ op: 'addVariant', prop: 'tone', value: 'dark', default: 'light', declarations: { color: 'white' } }],
    })
    expect(changed).toMatchObject({ failed: false })
    expect(await read('user-card/user-card.html')).toContain('data-tone="{tone}"')
    expect(await read('user-card/user-card.css')).toContain(".card[data-tone='dark']")
    expect(compileProject(await loadProject(directory)).ok).toBe(true)
    expect((await readdir(join(directory, 'user-card'))).sort()).toEqual(['user-card.css', 'user-card.fixtures.json', 'user-card.html'])
  })

  it('saves nothing when an operation fails or leaves an error', async () => {
    const before = await loadProject(directory)
    const { text } = await call('read_component', { component: 'user-list' })
    const attempt = (op: unknown) => call('apply_ops', {
      component: 'user-list', revision: revision(text), ops: [{ op: 'setAttr', node: [0], name: 'class', value: 'z' }, op],
    })
    const failed = await attempt({ op: 'remove', node: [9] })
    expect(failed.failed).toBe(true)
    expect(failed.text).toContain('Operation 2 (remove) failed: There is no node 9.')
    const invalid = await attempt({ op: 'insert', parent: [0], html: '{user.nmae}' })
    expect(invalid.failed).toBe(true)
    expect(invalid.text).toMatch(/user-list\/user-list\.html:\d+:\d+: "user\.nmae" does not exist here/)
    expect(await loadProject(directory)).toEqual(before)
  })

  it('refuses to change a component that was edited meanwhile', async () => {
    const { text } = await call('read_component', { component: 'app-button' })
    await writeFile(join(directory, 'app-button/app-button.css'), '.button { color: red }')
    const ops = [{ op: 'setAttr', node: [0], name: 'title', value: 'x' }]
    expect(await call('apply_ops', { component: 'app-button', revision: revision(text), ops })).toMatchObject({ failed: true })
    expect((await call('apply_ops', { component: 'app-button', ops })).text).toContain('revision is missing')
  })

  it('does not break components that use the changed one', async () => {
    const { text } = await call('read_component', { component: 'app-button' })
    const result = await call('apply_ops', {
      component: 'app-button', revision: revision(text), ops: [{ op: 'setAttr', node: [0], name: 'on-click', value: 'tap()' }],
    })
    expect(result.text).toContain('"app-button" does not emit "press"')
  })

  it.each(['../evil-one', 'evil/../../x-y', 'X-Y', 'plain'])('does not create "%s"', async (component) => {
    expect((await call('apply_ops', { component, ops: [{ op: 'create', html: '<b></b>' }] })).failed).toBe(true)
  })

  it('runs simultaneous changes one after the other', async () => {
    const { text } = await call('read_component', { component: 'app-button' })
    const change = (value: string) => call('apply_ops', {
      component: 'app-button', revision: revision(text), ops: [{ op: 'setAttr', node: [0], name: 'title', value }],
    })
    const results = await Promise.all([change('a'), change('b')])
    expect(results.map(({ failed }) => failed)).toEqual([false, true])
  })
})

describe('screenshot', () => {
  interface Image { data: string; mimeType: string }
  async function shoot(args: Record<string, unknown>): Promise<{ texts: string[]; images: Image[]; failed: boolean }> {
    const result = await client.callTool({ name: 'screenshot', arguments: args })
    const content = result.content as ({ type: 'text'; text: string } | ({ type: 'image' } & Image))[]
    return {
      texts: content.flatMap((part) => (part.type === 'text' ? [part.text] : [])),
      images: content.flatMap((part) => (part.type === 'image' ? [part] : [])),
      failed: result.isError === true,
    }
  }
  /** Width and height from the header of a PNG. */
  const sizeOf = ({ data }: Image): number[] => {
    const png = Buffer.from(data, 'base64')
    expect(png.subarray(1, 4).toString()).toBe('PNG')
    return [png.readUInt32BE(16), png.readUInt32BE(20)]
  }

  it('shows where the transitions end', async () => {
    const shot = async (transition: string): Promise<string> => {
      const { text } = await call('read_component', { component: 'still-card' })
      await call('apply_ops', { component: 'still-card', revision: revision(text), ops: [{ op: 'setStyle', selector: '.menu', media: '(min-width: 960px)', declarations: { transition } }] })
      return (await shoot({ component: 'still-card', width: 1280 })).images[0]!.data
    }
    // It is taller than the window, which is another one while the image is taken.
    await call('apply_ops', { component: 'still-card', ops: [
      { op: 'create', html: '<div class="tall"><p class="menu">Menu</p></div>' },
      { op: 'setStyle', selector: '.tall', declarations: { height: '3000px' } },
      { op: 'setStyle', selector: '.menu', declarations: { background: 'black' } },
      { op: 'setStyle', selector: '.menu', media: '(min-width: 960px)', declarations: { opacity: '0' } },
    ] })
    expect(await shot('opacity 3s') === await shot('none')).toBe(true)
  })

  it('says which components can show the texts of the site', async () => {
    await writeFile(join(directory, 'onesight.json'), JSON.stringify({ content: { path: 'texts/{language}', languages: ['es', 'en'] } }))
    const texts = async (language: string, lead: string): Promise<void> => {
      await mkdir(join(directory, 'texts', language), { recursive: true })
      await writeFile(join(directory, 'texts', language, 'a.yml'), `intro:\n  title: Uno\n  lead: Dos\n  button: Tres\nmore:\n  title: Uno\n${lead}facts:\n- title: Uno\n  lead: Dos\nplain: Uno\n`)
    }
    await texts('es', '  lead: Dos\n')
    await texts('en', '  lead: Two\n')
    const create = (component: string, element: string): Promise<{ failed: boolean }> => call('apply_ops', { component, ops: [
      { op: 'create', html: `<${element}><b>x</b><i>x</i></${element}>` },
      { op: 'addProp', name: 'title', type: 'string', fixture: 'One' },
      { op: 'addProp', name: 'lead', type: 'string', fixture: 'Two' },
      { op: 'addProp', name: 'headingId', type: 'string', fixture: 'three' },
      { op: 'setText', node: [0, 0], text: '{title}' },
      { op: 'setText', node: [0, 1], text: '{lead}' },
    ] })
    expect((await create('a-head', 'header')).failed).toBe(false)
    expect(await call('apply_ops', { component: 'a-fact', ops: [
      { op: 'create', html: '<article><b>x</b><i>x</i></article>' },
      { op: 'addProp', name: 'title', type: 'string', fixture: 'One' },
      { op: 'addProp', name: 'lead', type: 'string', fixture: 'Two' },
      { op: 'setText', node: [0, 0], text: '{title}' },
      { op: 'setText', node: [0, 1], text: '{lead}' },
    ] })).toMatchObject({ failed: false })
    const offered = async (): Promise<string[]> => {
      const { text } = await call('read_content', { file: 'a.yml', language: 'es' })
      expect(text).toContain('plain: Uno')
      return text.split('"a.yml#key" } ---\n')[1]?.split('\n') ?? []
    }
    const more = ['more: <a-fact title="{more.title}" lead="{more.lead}"></a-fact>', 'more: <a-head title="{more.title}" lead="{more.lead}"></a-head> (needs its own headingId)']
    const facts = 'facts, each one: <a-fact title="{item.title}" lead="{item.lead}"></a-fact>'
    // What would lose the button is not offered, until the project does it.
    expect(await offered()).toEqual([...more, facts])
    expect(await call('apply_ops', { component: 'a-page', ops: [
      { op: 'create', html: '<div></div>' },
      { op: 'setType', name: 'Intro', members: { title: 'string', lead: 'string' } },
      { op: 'addProp', name: 'hero', type: 'Intro', fixture: { title: 'One', lead: 'Two' } },
      { op: 'insert', parent: [0], index: 0, html: '<a-head title="{hero.title}" lead="{hero.lead}" headingId="x"></a-head>' },
    ] })).toMatchObject({ failed: false })
    const [first, ...others] = await offered()
    expect(first).toMatch(/^intro: <a-head .* \(already used so; needs its own headingId; does not show button\)$/)
    expect(others).toContain(facts)
    // It takes the whole part, but not only that.
    await call('apply_ops', { component: 'a-hero', ops: [
      { op: 'create', html: '<div><b>x</b></div>' },
      { op: 'setType', name: 'Full', members: { title: 'string', lead: 'string', button: 'string' } },
      { op: 'addProp', name: 'hero', type: 'Full', fixture: { title: 'One', lead: 'Two', button: 'Three' } },
      { op: 'addProp', name: 'url', type: 'string', fixture: '#' },
      { op: 'setText', node: [0, 0], text: '{hero.title}{url}' },
    ] })
    expect(await offered()).toContain('intro: <a-hero hero="{intro}"></a-hero> (also needs url)')
    // A text with markup would be seen as it is written, and one that a language lacks would be nothing.
    await texts('en', '  lead: <b>Two</b>\n')
    expect((await offered()).filter((line) => line.startsWith('more'))).toEqual([])
    // What is not translated is shown in the first language.
    await texts('en', '')
    expect((await offered()).filter((line) => line.startsWith('more'))).toHaveLength(2)
  })

  it('shows the images of the site, to choose one', async () => {
    expect((await call('show_images')).text).toContain('does not say which directory is "public"')
    await writeFile(join(directory, 'onesight.json'), JSON.stringify({ public: 'public' }))
    await mkdir(join(directory, 'public/images'), { recursive: true })
    expect((await call('show_images')).text).toContain('The site has no images')
    for (const [name, size] of [['red one', 20], ['blue', 10]]) {
      await writeFile(join(directory, `public/images/${name}.svg`), `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="5"><rect width="9" height="9"/></svg>`)
    }
    await writeFile(join(directory, 'public/images/wrong.png'), 'x')
    const { content } = await client.callTool({ name: 'show_images', arguments: {} }) as { content: { type: string; text?: string; data?: string }[] }
    expect(content[0]!.text).toBe('1. /images/blue.svg (10x5)\n2. /images/red%20one.svg (20x5)\n3. /images/wrong.png (cannot be shown)')
    expect(content[1]!.type).toBe('image')
    expect(content[1]!.data!.length).toBeGreaterThan(1000)
    expect((await call('show_images', { find: 'RED svg' })).text).toContain('1. /images/red%20one.svg')
    expect((await call('show_images', { find: 'green' })).failed).toBe(true)
    // Without HTTP, the assistant is in the same computer.
    expect((await call('add_file', { name: 'a.png' })).text).toContain('copy the file to ')
    expect((await call('add_file', { name: 'a.png', content: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') })).text).toContain('/images/a.png')
    expect((await call('add_file', { name: 'a.png', content: '%' })).failed).toBe(true)
  })

  it('reads, shows and changes the texts of the site', async () => {
    expect((await call('read_content', { file: 'a.yml', language: 'es' })).text).toContain('no "content" in onesight.json')
    await writeFile(join(directory, 'onesight.json'), JSON.stringify({ content: { path: 'texts/{language}', languages: ['es', 'en'] } }))
    for (const [language, title] of [['es', 'Uno'], ['en', 'One two three four five six seven']] as const) {
      await mkdir(join(directory, 'texts', language), { recursive: true })
      await writeFile(join(directory, 'texts', language, 'a.yml'), `# Texts\ntitle: ${title}\n`)
    }
    expect((await call('list_components')).text).toContain('Languages: es, en\nFiles, in each language: a.yml')
    const created = await call('apply_ops', { component: 'a-title', ops: [
      { op: 'create', html: '<p>x</p>' },
      { op: 'addProp', name: 'title', type: 'string', fixture: { $content: 'a.yml#title' } },
      { op: 'setText', node: [0, 0], text: '{title}' },
    ] })
    expect(created.text).toContain('"$content": "a.yml#title"')
    const width = 150
    const [es] = (await shoot({ component: 'a-title', width })).images
    const [en] = (await shoot({ component: 'a-title', width, language: 'en' })).images
    expect(sizeOf(en!)[1]).toBeGreaterThan(sizeOf(es!)[1]!)
    expect((await shoot({ component: 'a-title', language: 'fr' })).texts[0]).toContain('There are: es, en.')

    const change = { file: 'a.yml', language: 'es', key: 'title', before: 'Uno', value: 'Dos: 2' }
    expect(await call('set_content', change)).toEqual({ text: 'Saved: es/a.yml', failed: false })
    expect(await read('texts/es/a.yml')).toBe("# Texts\ntitle: 'Dos: 2'\n")
    expect((await call('set_content', change)).text).toContain('changed at the same time')
    expect((await call('set_content', { ...change, before: 'Dos: 2', value: 3 })).text).toContain('is a string')
    expect((await call('set_content', { ...change, file: '../en/a.yml' })).failed).toBe(true)
    expect(await read('texts/en/a.yml')).toContain('One two')

    await writeFile(join(directory, 'texts/en/a.yml'), 'title: [')
    const broken = (await call('list_components')).text
    expect(broken).toContain('texts/en/a.yml: ')
    expect(broken).toContain('There is no content file "a.yml", or it cannot be read. (en)')
  })

  it('shows the styles and files of the site, and names what is missing', async () => {
    const [before] = (await shoot({ component: 'app-button', fixtures: ['default'] })).images
    await writeFile(join(directory, 'onesight.json'), JSON.stringify({ public: '.', styles: ['site.css'], margin: 0 }))
    await writeFile(join(directory, 'wide.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="123"/>')
    await writeFile(join(directory, 'site.css'), ':root { --site-color: #123456; --color-accent: green }')
    const { texts, images } = await shoot({ component: 'app-button', fixtures: ['default'] })
    expect(texts).toEqual(['default:'])
    expect(sizeOf(images[0]!)[1]).toBe(sizeOf(before!)[1]! - 32)
    await call('apply_ops', { component: 'site-image', ops: [{ op: 'create', html: '<img src="/wide.svg" alt="">' }] })
    expect(sizeOf((await shoot({ component: 'site-image' })).images[0]!)[1]).toBeGreaterThanOrEqual(123)
    await rm(join(directory, 'wide.svg'))
    expect((await shoot({ component: 'site-image' })).texts).toEqual([
      'default: Not loaded, not in the project and screenshots have no network: /wide.svg',
    ])
    expect((await call('list_components')).text).toContain('--- custom properties of the site ---\n--site-color: #123456;')
  })

  it.each(['app-button', 'invoice-table', 'tab-bar', 'text-field', 'user-list'])('shows every case of %s', async (component) => {
    const cases = Object.keys(JSON.parse(await read(`${component}/${component}.fixtures.json`)) as object)
    const { texts, images } = await shoot({ component })
    expect(texts).toEqual(cases.map((name) => `${name}:`))
    expect(new Set(images.map(({ data }) => data)).size).toBe(cases.length)
    for (const image of images) expect(sizeOf(image)[1]).toBeGreaterThan(40)
  })

  it('takes chosen cases at a width', async () => {
    const { texts, images } = await shoot({ component: 'user-list', fixtures: ['compact'], width: 320 })
    expect(texts).toEqual(['compact:'])
    expect(sizeOf(images[0]!)[0]).toBe(320)
  })

  it('includes overlays, loads nothing from the network and says so', async () => {
    const plain = await shoot({ component: 'app-button', fixtures: ['default'] })
    const { text } = await call('read_component', { component: 'app-button' })
    const changed = await call('apply_ops', {
      component: 'app-button', revision: revision(text), ops: [
        { op: 'insert', parent: [0], html: '<span class="tip">tip<img src="https://example.com/a.png" alt=""></span>' },
        { op: 'setStyle', selector: '.tip', declarations: { position: 'absolute', top: '300px' } },
      ],
    })
    expect(changed.failed).toBe(false)
    const { texts, images } = await shoot({ component: 'app-button', fixtures: ['default'] })
    expect(texts[0]).toContain('no network: https://example.com/a.png')
    expect(sizeOf(plain.images[0]!)[1]).toBeLessThan(100)
    expect(sizeOf(images[0]!)[1]).toBeGreaterThan(300)
  })

  it('explains what is wrong', async () => {
    expect((await shoot({ component: 'nope' })).texts[0]).toContain('There is no component')
    expect((await shoot({ component: 'app-button', fixtures: ['nope'] })).texts[0]).toContain('There are: default, secondarySmall, disabled')
    await writeFile(join(directory, 'app-button/app-button.css'), '.button {')
    expect(await shoot({ component: 'app-button' })).toMatchObject({ failed: true, images: [] })
  })
})

describe('check_accessibility', () => {
  it.each(['app-button', 'invoice-table', 'tab-bar', 'text-field', 'user-list'])('finds nothing in %s', async (component) => {
    const cases = Object.keys(JSON.parse(await read(`${component}/${component}.fixtures.json`)) as object)
    const { text, failed } = await call('check_accessibility', { component })
    expect(failed).toBe(false)
    expect(text).toBe(`Checked with WCAG 2.2 AA: ${cases.join(', ')}. No problems found.`)
  })

  it('gives the node of a problem once, with the examples that have it', async () => {
    const html = await read('text-field/text-field.html')
    await writeFile(join(directory, 'text-field/text-field.html'), html.replace('<label for="{id}">', '<div>').replace('</label>', '</div>'))
    const { text } = await call('check_accessibility', { component: 'text-field' })
    expect(text.match(/Problem/g)).toHaveLength(1)
    expect(text).toMatch(/Problem \(critical\): .*\[label, WCAG 4\.1\.2\]\n  node 0\.1: <input [^\n]*\n  in: default, required, error\n/)
    expect(text).not.toContain('data-c-')
  })

  it('checks contrast, once for all the copies in a list', async () => {
    const css = await read('user-list/user-list.css')
    await writeFile(join(directory, 'user-list/user-list.css'), `${css}.list small { color: #ccc; }\n`)
    const { text } = await call('check_accessibility', { component: 'user-list', fixtures: ['default', 'compact'] })
    expect(text.match(/color-contrast/g)).toHaveLength(1)
    expect(text).toMatch(/node 0\.1\.0\.0\.1\.0: <small>[^]*in: default\n/)
  })

  it('says together what a person has to review for the same reason', async () => {
    await call('apply_ops', { component: 'a-word', ops: [{ op: 'create', html: '<i>four</i>' }] })
    await call('apply_ops', { component: 'a-poster', ops: [
      { op: 'create', html: '<div class="poster"><p>one</p><p>two</p><p>three</p><a-word></a-word></div>' },
      { op: 'setStyle', selector: '.poster', declarations: { background: 'linear-gradient(red, blue)' } },
    ] })
    const { text } = await call('check_accessibility', { component: 'a-poster' })
    expect(text).toContain('0 to fix, 4 to review by a person.')
    expect(text.match(/color-contrast/g)).toHaveLength(1)
    expect(text).toMatch(/To review by a person, 4 elements: .*\n  nodes 0\.0, 0\.1, 0\.2\n  written by a-word, in 0\.3: 1\n/)
  })

  it('tells apart what another component writes', async () => {
    const css = await read('app-button/app-button.css')
    await writeFile(join(directory, 'app-button/app-button.css'), `${css}.button { color: #eee !important; background: #fff !important; }\n`)
    const { text } = await call('check_accessibility', { component: 'invoice-table', fixtures: ['removable'] })
    expect(text).toContain('color-contrast')
    expect(text).toContain('node 0.2.0.0.3.0.0, written by app-button: fix it there: <button')
  })

  it('tells apart the content of an example', async () => {
    const path = join(directory, 'user-list/user-list.fixtures.json')
    const fixtures = JSON.parse(await readFile(path, 'utf8')) as Record<string, { slots?: Record<string, string> }>
    fixtures.default!.slots = { header: '<img src="data:,">' }
    await writeFile(path, JSON.stringify(fixtures))
    const { text } = await call('check_accessibility', { component: 'user-list', fixtures: ['default'] })
    expect(text).toContain('image-alt')
    expect(text).toContain('node 0, in the slot content of the example: <img')
  })

  it('explains what is wrong', async () => {
    expect((await call('check_accessibility', { component: 'nope' })).text).toContain('There is no component')
    expect((await call('check_accessibility', { component: 'app-button', fixtures: ['nope'] })).failed).toBe(true)
  })
})

describe('export', () => {
  it.each([['vue', 'vue'], ['react', 'tsx'], ['svelte', 'svelte'], ['jq79', 'html']])('returns the %s code of a component', async (target, extension) => {
    const { text, failed } = await call('export', { target, component: 'user-list' })
    expect(failed).toBe(false)
    expect(text).toContain(`--- user-list/user-list.${extension} ---`)
    expect(text).not.toContain('app-button')
  })

  it('writes everything to the output directory, and only what changed', async () => {
    const output = join(directory, 'exported')
    await client.close()
    client = await connect(output)
    const first = await call('export', { target: 'react' })
    expect(first.text).toContain('Exported 5 components')
    expect((await readdir(join(output, 'react'))).sort()).toEqual([
      'app-button', 'invoice-table', 'tab-bar', 'text-field', 'tokens.css', 'types.ts', 'user-list',
    ])
    expect((await call('export', { target: 'react' })).text).toContain('Nothing had changed.')
    await writeFile(join(directory, 'user-list/user-list.css'), '.list { color: red }')
    expect((await call('export', { target: 'react' })).text).toContain('Changed: user-list/user-list.css')
  })

  it('does not export a project with errors', async () => {
    await writeFile(join(directory, 'tab-bar/tab-bar.css'), '.tabs {')
    const { text, failed } = await call('export', { target: 'vue', component: 'user-list' })
    expect(failed).toBe(true)
    expect(text).toContain('tab-bar/tab-bar.css')
  })
})

describe('the exports to a site', () => {
  let root: string
  let site: Client
  const use = async (name: string, args: Record<string, unknown> = {}): Promise<{ text: string; failed: boolean }> => {
    const { content, isError } = await site.callTool({ name, arguments: args })
    return { text: (content as { text: string }[]).map(({ text }) => text).join('\n'), failed: isError === true }
  }
  const written = async (): Promise<unknown> => JSON.parse(await readFile(join(root, 'design/onesight.json'), 'utf8'))
  const has = (path: string): Promise<boolean> => readFile(join(root, path)).then(() => true, () => false)

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'onesight-site-'))
    await cp(examples, join(root, 'design'), { recursive: true })
    await mkdir(join(root, 'src'))
    await writeFile(join(root, 'package.json'), '{ "dependencies": { "react": "19" } }')
    await writeFile(join(root, 'design/onesight.json'), '{ "margin": 0 }\n')
    await mkdir(join(root, 'design/people'))
    await writeFile(join(root, 'design/people/people.html'), '<template view="people" props="title: string"><main><button type="button" on-click="save()">{title}</button></main></template>')
    await writeFile(join(root, 'design/people/people.css'), '')
    await writeFile(join(root, 'design/people/people.fixtures.json'), '{ "default": { "props": { "title": "People" } } }')
    const [near, far] = InMemoryTransport.createLinkedPair()
    site = new Client({ name: 'test', version: '0.0.0' })
    await Promise.all([createServer(join(root, 'design'), { output: undefined, scripts: page }).connect(far), site.connect(near)])
  })
  afterEach(async () => {
    await site.close()
    await rm(root, { recursive: true })
  })

  it('offers a place, exports there, changes the shape and stops', async () => {
    const none = await use('read_exports')
    expect(none.text).toContain('nothing is exported')
    expect(none.text).toContain('uses react. A place for the code is "../src/design"')

    expect((await use('set_export', { target: 'react', settings: { to: '../src/design' } })).text).toContain('Saved: onesight.json')
    expect(await has('src/design/people/people.tsx')).toBe(true)
    expect(await has('src/design/App.tsx')).toBe(false)

    const settings = { to: '../src/design', as: 'application', router: 'history' }
    const { text } = await use('set_export', { target: 'react', settings })
    expect(await written()).toEqual({ margin: 0, export: { react: settings } })
    expect(await has('src/design/App.tsx')).toBe(true)
    expect(text).toContain('people: src/design/people/people.code.ts (not written); data: title; events: save; not in the code yet: title, save')

    await writeFile(join(root, 'src/design/people/people.code.ts'), "export const load = async () => ({ title: 'x' })\nexport const on = { save() {} }\n")
    expect((await use('read_exports')).text).toContain('people.code.ts (written); data: title; events: save\n')
    expect((await use('set_export', { target: 'react', settings })).text).toContain('It was already so.')

    expect((await use('set_export', { target: 'react', settings: null })).failed).toBe(false)
    expect(await written()).toEqual({ margin: 0 })
    expect(await has('src/design/App.tsx')).toBe(true)
  })

  it('changes nothing if the settings are wrong', async () => {
    await mkdir(join(root, 'src/mine'))
    await writeFile(join(root, 'src/mine/a.ts'), '')
    const wrong: [Record<string, unknown>, string][] = [
      [{ target: 'react' }, 'missing field `settings`'],
      [{ target: 'angular', settings: { to: '../src/design' } }, 'unknown variant'],
      [{ target: 'react', settings: { to: '../src/design', as: 'web' } }, 'Only astro'],
      [{ target: 'react', settings: { to: '../src/design', as: 'application', router: 'vue-router' } }, 'only for vue'],
      [{ target: 'react', settings: { to: '../../out' } }, 'Nothing was saved'],
      [{ target: 'react', settings: { to: '../src/mine' } }, 'already has other files'],
      [{ target: 'vue', settings: null }, 'is not exported'],
    ]
    for (const [args, message] of wrong) {
      const { text, failed } = await use('set_export', args)
      expect([args, failed]).toEqual([args, true])
      expect(text).toContain(message)
    }
    expect(await readFile(join(root, 'design/onesight.json'), 'utf8')).toBe('{ "margin": 0 }\n')
  })

  it('says why the settings cannot be used', async () => {
    await writeFile(join(root, 'design/onesight.json'), '{ "export": { "react": 3 } }')
    expect((await use('read_exports')).text).toContain('--- problems in onesight.json ---')
    expect((await use('set_export', { target: 'react', settings: { to: '../src/design' } })).failed).toBe(true)
    const refused = await use('apply_ops', { component: 'x-new', ops: [{ op: 'create', html: '<b>{nope}</b>' }] })
    expect([refused.failed, refused.text]).toEqual([true, expect.stringContaining('--- problems in onesight.json ---')])
  })
})
