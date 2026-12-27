import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { FakeGitHub } from './github.js'
import { freePort, MailBox } from './mail.js'
import type { RunningServer } from './rust.js'

let folder: string
let github: FakeGitHub
let server: RunningServer & { readonly code: string | null }
let startServer: typeof import('./rust.js').startServer
const box = new MailBox()
const repository = await mkdtemp(join(tmpdir(), 'onesight-repository-'))
beforeAll(async () => {
  github = new FakeGitHub(repository)
  // The program that the tests call starts with it.
  process.env['ONESIGHT_GITHUB_API'] = await github.open()
  ;({ startServer } = await import('./rust.js'))
})
afterAll(async () => {
  await github.close()
  await rm(repository, { recursive: true })
})

const put = async (path: string, content: string | Buffer): Promise<void> => {
  await mkdir(dirname(join(folder, path)), { recursive: true })
  await writeFile(join(folder, path), content)
  if (path.startsWith(WEB) && path.endsWith('.html')) await writeFile(join(folder, path.replace('.html', '.fixtures.json')), '{ "default": { "props": {} } }')
}
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 254, 1])
const WEB = 'all/acme/apps/web'
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'onesight-github-'))
  await rm(repository, { recursive: true })
  await mkdir(repository)
  github.start()
  github.pulls = []
  github.asked.length = 0
  box.received.length = 0
  await box.open()
  for (const page of ['home', 'index', 'login']) await put(`editor/${page}.html`, `the page ${page}`)
  await put('all/acme/onesight.project.json', '{}')
  await put(`${WEB}/onesight.json`, '{ "public": "public", "brand": "../../brands/main", "export": { "react": {} } }')
  await put('all/acme/brands/main/brand.json', '{ "name": "Main" }')
  await put('all/acme/brands/main/images/the logo.png', PNG)
  await put(`${WEB}/public/images/hero.png`, PNG)
  await put(`${WEB}/public/images/unused.png`, PNG)
  await put(`${WEB}/my-hero/my-hero.html`, '<template component="my-hero"><section class="hero"><img src="/images/hero.png" alt="A hill"><img src="/@brand/images/the%20logo.png" alt="Acme"><h1>Hello</h1></section></template>\n')
  await put(`${WEB}/my-hero/my-hero.css`, '.hero { color: red; }\n')
  await put(`${WEB}/old-one/old-one.html`, '<template component="old-one"><p>Old</p></template>\n')
  server = await startServer(join(folder, 'all'), await freePort(), join(folder, 'editor'))
})
afterEach(async () => {
  await server.close()
  await box.close()
  await rm(folder, { recursive: true })
})

class Person {
  cookie = ''
  constructor(readonly email: string) {}
  async ask(path: string, body?: unknown): Promise<{ status: number; json: any; text: string; headers: Headers }> {
    const response = await fetch(server.url + path, {
      redirect: 'manual', headers: { ...(this.cookie && { Cookie: this.cookie }), ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }),
    })
    const cookie = response.headers.get('set-cookie')
    if (cookie) this.cookie = cookie.split(';')[0]!
    const text = await response.text()
    return { status: response.status, text, headers: response.headers, json: /^[{[]/.test(text) ? JSON.parse(text) : undefined }
  }
  /** What an administrator confirms with a code by mail. */
  async confirming(path: string, body: unknown): ReturnType<Person['ask']> {
    const { status, json } = await this.ask(path, body)
    expect([status, json.confirm?.ways], path).toEqual([403, ['email']])
    expect(await this.ask('api/account/confirm/start', { id: json.confirm.id, by: 'email' })).toMatchObject({ status: 200 })
    expect(await this.ask('api/account/confirm', { id: json.confirm.id, code: await box.confirmation(this.email) })).toMatchObject({ status: 200 })
    return this.ask(path, body)
  }
}
async function setUp(): Promise<Person> {
  const ana = new Person('ana@example.com')
  const mail = { host: '127.0.0.1', port: box.port, from: 'onesight@example.com', tls: 'none' }
  await ana.ask('api/account/setup', { token: server.code, email: ana.email, mail })
  expect((await ana.ask('api/account/setup/code', { token: server.code, code: await box.code(ana.email) })).status).toBe(200)
  return ana
}
async function invite(by: Person, email: string, role: string): Promise<Person> {
  await by.ask('api/people', { project: 'acme', email, role })
  await box.next(email)
  const person = new Person(email)
  await person.ask('api/account/code', { email })
  await person.ask('api/account/enter', { email, code: await box.code(email) })
  return person
}
const API = 'acme/apps/web/-/api/github'
const place = { repository: 'acme/site', branch: '', target: 'react', to: 'src/design', pages: null, public: 'public' }
const withToken = { ...place, with: 'token', token: 'good_token' }

it('asks for a pull request with the code and the images that it uses', async () => {
  const ana = await setUp()
  github.commit('main', { 'src/design/Mine/notes.txt': 'mine', 'README.md': 'site' })
  expect((await ana.ask(API)).json).toEqual({ place: null, hasApp: false, hasToken: false, isOwner: true, isAdmin: true })
  expect((await ana.ask(API, withToken)).json).toMatchObject({ place: { ...place, branch: 'main', with: 'token', pull: null }, hasToken: true })

  const { status, json } = await ana.ask(`${API}/publish`, {})
  expect([status, json]).toMatchObject([200, { pull: { url: 'https://github.com/acme/site/pull/1', number: 1 }, deleted: 0, isNew: true }])
  expect(github.pulls).toMatchObject([{ title: 'Update the design acme-web', head: { ref: '1sight/acme-web' }, base: { ref: 'main' } }])
  const files = github.files('1sight/acme-web')
  expect(files).toEqual(expect.arrayContaining(['README.md', 'public/@brand/images/the logo.png', 'public/images/hero.png', 'src/design/my-hero/my-hero.tsx', 'src/design/Mine/notes.txt', 'src/design/old-one/old-one.tsx']))
  expect(files).not.toContain('public/images/unused.png')
  expect(github.git(['rev-parse', '1sight/acme-web:public/images/hero.png']).trim()).toBe(github.git(['hash-object', '--stdin'], PNG).trim())
  // Nothing goes to the branch of the site.
  expect(github.files('main')).toEqual(['README.md', 'src/design/Mine/notes.txt'])

  // Without changes, there is nothing to add.
  expect((await ana.ask(`${API}/publish`, {})).json).toMatchObject({ pull: { number: 1 }, written: 0, deleted: 0, isNew: false })

  // The next changes go to the same one, over what others did in it, and what is not in the design leaves.
  github.commit('1sight/acme-web', { 'src/app.ts': 'theirs' })
  await rm(join(folder, WEB, 'old-one'), { recursive: true })
  await put(`${WEB}/my-hero/my-hero.html`, '<template component="my-hero"><section class="hero"><h1>Bye</h1></section></template>\n')
  expect((await ana.ask(`${API}/publish`, {})).json).toMatchObject({ pull: { number: 1 }, isNew: false })
  expect(github.read('1sight/acme-web', 'src/design/my-hero/my-hero.tsx')).toContain('Bye')
  expect(github.files('1sight/acme-web')).toEqual(expect.arrayContaining(['src/app.ts', 'src/design/Mine/notes.txt', 'public/images/hero.png']))
  expect(github.files('1sight/acme-web').filter((path) => path.includes('/old-one/'))).toEqual([])
  expect(github.pulls).toHaveLength(1)
})

it('takes the fonts with the code, and leaves the style sheet of the user', async () => {
  const ana = await setUp()
  github.commit('main', { 'README.md': 'site' })
  const settings = { public: 'public', export: { react: {} } }
  await put(`${WEB}/onesight.json`, JSON.stringify({ ...settings, fonts: { Brand: [{ src: '/fonts/a.woff2' }] } }))
  await put(`${WEB}/public/fonts/a.woff2`, Buffer.from([0x77, 0x4f, 0x46, 0x32, 0, 255]))
  await ana.ask(API, withToken)
  await ana.ask(`${API}/publish`, {})
  const ours = '1sight/acme-web'
  expect(github.files(ours)).toEqual(expect.arrayContaining(['public/fonts/a.woff2', 'src/design/fonts.css']))
  expect(github.read(ours, 'src/design/fonts.css')).toContain('font-family: "Brand"')
  expect(github.pulls[0]).toMatchObject({ body: expect.stringContaining('Import fonts.css once in the site.') })
  // Without fonts, the style sheet goes. Their files stay, as the images do: they can be of the site too.
  await put(`${WEB}/onesight.json`, JSON.stringify(settings))
  expect((await ana.ask(`${API}/publish`, {})).json).toMatchObject({ deleted: 1 })
  expect(github.files(ours)).toContain('public/fonts/a.woff2')
  github.commit(ours, { 'src/design/fonts.css': '/* mine */' })
  await put(`${WEB}/onesight.json`, JSON.stringify({ ...settings, fonts: { Brand: [{ src: '/fonts/a.woff2' }] } }))
  await ana.ask(`${API}/publish`, {})
  expect(github.read(ours, 'src/design/fonts.css')).toBe('/* mine */')
})

it('starts another one when the last one was merged', async () => {
  const ana = await setUp()
  await ana.ask(API, withToken)
  await ana.ask(`${API}/publish`, {})
  github.pulls[0]!.state = 'closed'
  github.git(['update-ref', 'refs/heads/main', '1sight/acme-web'])
  const merged = github.git(['rev-parse', '1sight/acme-web'])
  expect((await ana.ask(`${API}/publish`, {})).json).toEqual({ pull: null, written: 0, deleted: 0, isNew: false })
  await put(`${WEB}/my-hero/my-hero.css`, '.hero { color: blue; }\n')
  expect((await ana.ask(`${API}/publish`, {})).json).toMatchObject({ pull: { number: 2 }, isNew: true })
  expect(github.pulls[1]!.head.ref).toBe(`1sight/acme-web-${merged.slice(0, 7)}`)
  expect(github.git(['rev-parse', '1sight/acme-web'])).toBe(merged)
})

/** A web with a page that asks for its data. */
async function putWeb(more: object = {}): Promise<void> {
  await put(`${WEB}/home/home.html`, '<template view="home" props="title: string"><h1>{title}</h1></template>\n')
  await writeFile(join(folder, WEB, 'home/home.fixtures.json'), '{ "default": { "props": { "title": "Example" } } }')
  await put(`${WEB}/views.json`, '{ "start": "home", "views": { "home": { "title": "Home", "path": "/" } } }')
  await put(`${WEB}/onesight.json`, JSON.stringify({ public: 'public', brand: '../../brands/main', export: { astro: { as: 'web', ...more } } }))
}

it('knows the code that the user wrote in the repository, and leaves it', async () => {
  const ana = await setUp()
  await putWeb()
  // What the design becomes is said once, so the repository takes the export that there is.
  await ana.ask(API, { ...withToken, pages: 'src/pages' })
  const view = async (): Promise<any> => (await ana.ask('acme/apps/web/-/api/exports?code')).json.targets[0].views[0]
  expect(await view()).toMatchObject({ view: 'home', file: 'src/design/home/home.code.ts', exists: false, is_waiting: false, missing: ['title'] })

  const code = 'export const load = () => ({ title: "Mine" })\n'
  github.commit('main', { 'src/design/home/home.code.ts': code, 'src/pages/about.astro': 'mine' })
  expect(await view()).toMatchObject({ exists: true, is_unfinished: false, missing: [] })
  expect(await ana.ask(`${API}/publish`, {})).toMatchObject({ status: 200 })
  const head = '1sight/acme-web'
  expect(github.read(head, 'src/design/home/home.code.ts')).toBe(code)
  expect(github.read(head, 'src/pages/[...path].astro')).toContain('../design/web')
  expect(github.read(head, 'src/pages/about.astro')).toBe('mine')
})

it('begins the code of a view with the next pull request', async () => {
  const ana = await setUp()
  await putWeb()
  const editor = 'acme/apps/web/-/'
  const begin = (view?: string) => ana.ask(`${editor}api/code`, { target: 'astro', view })
  const state = async (): Promise<any> => (await ana.ask(`${editor}api/exports?code`)).json.targets[0]
  expect((await begin('home')).json.error).toContain('Choose first a place for the code')
  expect(await state()).toMatchObject({ has_place: false })
  await ana.ask(API, withToken)
  expect((await begin('nothing')).status).toBe(422)
  expect((await begin('home')).json).toEqual({ file: 'src/design/home/home.code.ts' })
  expect((await begin()).json).toEqual({ file: 'src/design/shared.code.ts' })
  expect(await state()).toMatchObject({ has_place: true, shared: { is_waiting: true }, views: [{ is_waiting: true, exists: false }] })
  await ana.ask(`${API}/publish`, {})
  const head = '1sight/acme-web'
  expect(github.read(head, 'src/design/home/home.code.ts')).toContain("from './home.types'")
  expect(github.files(head)).toContain('src/design/shared.code.ts')
  expect(await state()).toMatchObject({ shared: { exists: true }, views: [{ is_waiting: false, exists: true, is_unfinished: true }] })
  // It is of the user now.
  github.commit(head, { 'src/design/home/home.code.ts': 'mine' })
  await begin('home')
  await ana.ask(`${API}/publish`, {})
  expect(github.read(head, 'src/design/home/home.code.ts')).toBe('mine')
})

it('says why it cannot be', async () => {
  const ana = await setUp()
  const refusal = async (change: object): Promise<string> => (await ana.ask(API, { ...withToken, ...change })).json.error
  expect((await ana.ask(`${API}/publish`, {})).json.error).toContain('Choose first the repository')
  expect(await refusal({ token: 'bad_token' })).toContain('does not take the token')
  expect(await refusal({ token: 'weak_token' })).toContain('Contents and Pull requests')
  expect(await refusal({ token: '' })).toContain('has no token')
  expect(await refusal({ repository: 'acme/other' })).toContain('does not find it')
  expect(await refusal({ repository: 'acme/../x' })).toContain('owner/name')
  expect(await refusal({ branch: 'next' })).toContain('has no branch "next"')
  expect(await refusal({ to: '../out' })).toContain('directory of the repository')
  expect(await refusal({ to: '.github/workflows' })).toContain('directory of the repository')
  expect(await refusal({ to: 'public' })).toContain('only for the code')
  expect(await refusal({ with: 'app' })).toContain('no app of GitHub')
  // None of them was saved.
  expect((await ana.ask(API)).json).toMatchObject({ place: null, hasToken: false })

  await ana.ask(API, withToken)
  await put(`${WEB}/my-hero/my-hero.html`, '<template component="my-hero"><p>{nothing}</p></template>\n')
  expect((await ana.ask(`${API}/publish`, {})).json.error).toContain('The design has errors')
  await put(`${WEB}/onesight.json`, '{}')
  await put(`${WEB}/my-hero/my-hero.html`, '<template component="my-hero"><p>Hello</p></template>\n')
  expect((await ana.ask(`${API}/publish`, {})).json.error).toContain('Choose first what the design becomes')
  expect(github.pulls).toEqual([])
})

it('is connected by the owners, and used by the editors, and nobody sees the token', async () => {
  const ana = await setUp()
  const [olga, leo] = [await invite(ana, 'olga@example.com', 'owner'), await invite(ana, 'leo@example.com', 'editor')]
  expect(await leo.ask(API, withToken)).toMatchObject({ status: 403 })
  expect(await leo.ask(`${API}/forget`, {})).toMatchObject({ status: 403 })
  expect(await olga.ask(API, withToken)).toMatchObject({ status: 200 })
  const seen = await leo.ask(API)
  expect(seen.json).toMatchObject({ isOwner: false, isAdmin: false, hasToken: true })
  expect(seen.text).not.toContain('good_token')
  expect(await leo.ask(`${API}/publish`, {})).toMatchObject({ status: 200, json: { isNew: true } })
  expect(await new Person('eve@example.com').ask(`${API}/publish`, {})).toMatchObject({ status: 401 })

  expect((await olga.ask(`${API}/forget`, {})).json).toMatchObject({ place: null, hasToken: false })

  // A new design in the place of an old one does not go where that one did.
  await olga.ask(API, withToken)
  await rm(join(folder, WEB), { recursive: true })
  expect((await olga.ask('api/home/create', { kind: 'app', name: 'Web', project: 'acme' })).json).toMatchObject({ path: 'acme/apps/web' })
  expect((await olga.ask(API)).json).toMatchObject({ place: null })
})

it('is published by an assistant only if an owner allows it', async () => {
  const ana = await setUp()
  const leo = await invite(ana, 'leo@example.com', 'editor')
  const { json: { token } } = await leo.ask('api/account/tokens', { name: 'Claude', project: 'acme' })
  const mcp = async (method: string, params: object = {}): Promise<any> => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
    return (await (await fetch(`${server.url}acme/apps/web/-/mcp`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()).result
  }
  const publish = async (): Promise<string> => (await mcp('tools/call', { name: 'publish' })).content[0].text
  expect((await mcp('tools/list')).tools.map(({ name }: { name: string }) => name)).toContain('publish')
  expect(await publish()).toContain('Choose first the repository')
  await ana.ask(API, withToken)
  expect(await publish()).toContain('An owner of the project can allow it')
  expect(await leo.ask(API, { ...withToken, assistants: true })).toMatchObject({ status: 403 })
  expect(github.pulls).toEqual([])

  expect((await ana.ask(API, { ...withToken, token: '', assistants: true })).json.place).toMatchObject({ assistants: true })
  expect(await publish()).toMatch(/^There is a new pull request: https:\/\/github\.com\/acme\/site\/pull\/1\n/)
  expect(await publish()).toContain('already has the design as it is now')
  expect(github.files('main')).toEqual([''])
  await ana.ask(API, { ...withToken, token: '', assistants: false })
  expect(await publish()).toContain('Assistants cannot publish')
})

it('works with an app of GitHub that an administrator makes', async () => {
  const ana = await setUp()
  const olga = await invite(ana, 'olga@example.com', 'owner')
  expect(await olga.ask('api/accounts/github', {})).toMatchObject({ status: 403 })
  expect(await ana.ask('api/accounts/github', { organization: 'a/b' })).toMatchObject({ status: 400 })
  const { address, manifest } = (await ana.confirming('api/accounts/github', { organization: 'acme' })).json
  expect(address).toMatch(/^https:\/\/github\.com\/organizations\/acme\/settings\/apps\/new\?state=[\w-]{43}$/)
  const own = server.url.slice(0, -1)
  expect(JSON.parse(manifest)).toMatchObject({ redirect_url: `${own}/api/accounts/github/made`, public: false, default_permissions: { contents: 'write', pull_requests: 'write' } })
  expect((await ana.ask('')).headers.get('content-security-policy')).toContain('form-action https://github.com;')
  expect((await ana.ask('acme/apps/web/-/')).headers.get('content-security-policy')).toContain("form-action 'none'")

  // Only who asked for it can bring it, and once.
  const state = new URL(address).searchParams.get('state')
  expect(await ana.ask('api/accounts/github/made?code=one-code&state=other')).toMatchObject({ status: 403 })
  const made = await ana.ask(`api/accounts/github/made?code=one-code&state=${state}`)
  expect([made.status, made.headers.get('location')]).toEqual([303, 'https://github.com/apps/1sight-test/installations/new'])
  expect(await ana.ask(`api/accounts/github/made?code=one-code&state=${state}`)).toMatchObject({ status: 403 })
  const accounts = await ana.ask('api/accounts')
  expect(accounts.json.github).toEqual({ name: '1sight test', url: 'https://github.com/apps/1sight-test' })
  expect(accounts.text).not.toContain('PRIVATE KEY')

  // Its repositories are of all the projects, so an owner does not choose them.
  expect((await ana.ask(`${API}/repositories`)).json).toEqual(['acme/site'])
  expect(await olga.ask(`${API}/repositories`)).toMatchObject({ status: 403 })
  const withApp = { ...place, with: 'app' }
  expect(await olga.ask(API, withApp)).toMatchObject({ status: 403 })
  expect((await ana.ask(API, { ...withApp, repository: 'acme/other' })).json.error).toContain('cannot enter in acme/other')
  expect((await ana.ask(API, withApp)).json).toMatchObject({ place: { with: 'app', branch: 'main' }, hasApp: true })
  expect(await olga.ask(API, { ...withApp, to: 'src/other' })).toMatchObject({ status: 200 })
  expect((await olga.ask(`${API}/publish`, {})).json).toMatchObject({ pull: { number: 1 }, isNew: true })
  expect(github.files('1sight/acme-web')).toContain('src/other/my-hero/my-hero.tsx')
  // For that repository and no other.
  expect(github.asked.filter(({ path }) => path.endsWith('/access_tokens')).at(-1)!.body).toEqual({ repositories: ['site'] })

  await ana.confirming('api/accounts/github/remove', {})
  expect((await olga.ask(`${API}/publish`, {})).json.error).toContain('no app of GitHub any more')
})

it('is not on a computer of one person', async () => {
  const { startHome } = await import('./rust.js')
  const home = await startHome(join(folder, 'all'), { port: 0, editorDirectory: join(folder, 'editor') })
  try {
    expect(await (await fetch(`${home.url}${API}`)).json()).toBe(null)
    expect((await fetch(`${home.url}${API}/publish`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(404)
  } finally {
    await home.close()
  }
  expect(await readFile(join(folder, WEB, 'onesight.json'), 'utf8')).not.toContain('github')
})
