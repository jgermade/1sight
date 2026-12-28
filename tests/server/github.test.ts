import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { Browser } from './browser.js'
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
  github.accounts = [{ id: 70, login: 'acme' }]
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

class Person extends Browser {
  constructor(email: string) { super(email, () => server.url, box) }
}
const setUp = (): Promise<Person> => new Person('ana@example.com').setUp(server.code)
/** Makes the app of GitHub, which is of acme. */
async function connect(ana: Person): Promise<void> {
  const { address } = (await ana.confirming('api/accounts/github', { organization: 'acme' })).json
  expect((await ana.ask(`api/accounts/github/made?code=one-code&state=${new URL(address).searchParams.get('state')}`)).status).toBe(303)
}
async function setUpWithGitHub(): Promise<Person> {
  const ana = await setUp()
  await connect(ana)
  return ana
}
async function invite(by: Person, email: string, role: string): Promise<Person> {
  await by.ask('api/people', { project: 'acme', email, role })
  await box.next(email)
  return new Person(email).enter()
}
const API = 'acme/apps/web/-/api/github'
const place = { repository: 'acme/site', branch: '', target: 'react', to: 'src/design', pages: null, public: 'public' }
const chosen = { ...place, with: 'app' }

it('asks for a pull request with the code and the images that it uses', async () => {
  const ana = await setUpWithGitHub()
  github.commit('main', { 'src/design/Mine/notes.txt': 'mine', 'README.md': 'site' })
  expect((await ana.ask(API)).json).toEqual({ place: null, hasApp: true, isOwner: true, isAdmin: true })
  expect((await ana.ask(API, chosen)).json).toMatchObject({ place: { ...place, branch: 'main', with: 'app', pull: null } })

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
  const ana = await setUpWithGitHub()
  github.commit('main', { 'README.md': 'site' })
  const settings = { public: 'public', export: { react: {} } }
  await put(`${WEB}/onesight.json`, JSON.stringify({ ...settings, fonts: { Brand: [{ src: '/fonts/a.woff2' }] } }))
  await put(`${WEB}/public/fonts/a.woff2`, Buffer.from([0x77, 0x4f, 0x46, 0x32, 0, 255]))
  await ana.ask(API, chosen)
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

it('takes the code of a view with the design, and away with it', async () => {
  const ana = await setUpWithGitHub()
  github.commit('main', { 'README.md': 'site' })
  await put(`${WEB}/onesight.json`, '{ "export": { "astro": { "as": "web" } } }')
  await put(`${WEB}/ask/ask.html`, '<template view="ask"><form on-submit="send()"><button>Send</button></form></template>')
  await put(`${WEB}/ask/ask.client.ts`, 'export const on = { send: () => {} }\n')
  await ana.ask(API, { ...chosen, target: 'astro' })
  expect((await ana.ask(`${API}/publish`, {})).status).toBe(200)
  const ours = '1sight/acme-web'
  expect(github.read(ours, 'src/design/ask/ask.client.ts')).toContain('send: () => {}')
  await rm(join(folder, WEB, 'ask/ask.client.ts'))
  expect((await ana.ask(`${API}/publish`, {})).json).toMatchObject({ deleted: 1 })
  expect(github.files(ours)).not.toContain('src/design/ask/ask.client.ts')
  expect(github.files(ours)).toContain('src/design/ask/ask.astro')
})

it('starts another one when the last one was merged', async () => {
  const ana = await setUpWithGitHub()
  await ana.ask(API, chosen)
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
  const ana = await setUpWithGitHub()
  await putWeb()
  // What the design becomes is said once, so the repository takes the export that there is.
  await ana.ask(API, { ...chosen, pages: 'src/pages' })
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
  const ana = await setUpWithGitHub()
  await putWeb()
  const editor = 'acme/apps/web/-/'
  const begin = (view?: string) => ana.ask(`${editor}api/code`, { target: 'astro', view })
  const state = async (): Promise<any> => (await ana.ask(`${editor}api/exports?code`)).json.targets[0]
  expect((await begin('home')).json.error).toContain('Choose first a place for the code')
  expect(await state()).toMatchObject({ has_place: false })
  await ana.ask(API, chosen)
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
  const ana = await setUpWithGitHub()
  const refusal = async (change: object): Promise<string> => (await ana.ask(API, { ...chosen, ...change })).json.error
  expect((await ana.ask(`${API}/publish`, {})).json.error).toContain('Choose first the repository')
  expect(await refusal({ with: 'token' })).toContain('connection of the server')
  expect(await refusal({ repository: 'acme/other' })).toContain('cannot use acme/other')
  expect(await refusal({ repository: 'acme/../x' })).toContain('owner/name')
  expect(await refusal({ branch: 'next' })).toContain('has no branch "next"')
  expect(await refusal({ to: '../out' })).toContain('directory of the repository')
  expect(await refusal({ to: '.github/workflows' })).toContain('directory of the repository')
  expect(await refusal({ to: 'public' })).toContain('only for the code')
  // None of them was saved.
  expect((await ana.ask(API)).json).toMatchObject({ place: null })

  await ana.ask(API, chosen)
  await put(`${WEB}/my-hero/my-hero.html`, '<template component="my-hero"><p>{nothing}</p></template>\n')
  expect((await ana.ask(`${API}/publish`, {})).json.error).toContain('The design has errors')
  await put(`${WEB}/onesight.json`, '{}')
  await put(`${WEB}/my-hero/my-hero.html`, '<template component="my-hero"><p>Hello</p></template>\n')
  expect((await ana.ask(`${API}/publish`, {})).json.error).toContain('Choose first what the design becomes')
  expect(github.pulls).toEqual([])
})

it('is chosen by the owners, and used by the editors', async () => {
  const ana = await setUpWithGitHub()
  const [olga, leo] = [await invite(ana, 'olga@example.com', 'owner'), await invite(ana, 'leo@example.com', 'editor')]
  expect(await leo.ask(API, chosen)).toMatchObject({ status: 403 })
  expect(await leo.ask(`${API}/forget`, {})).toMatchObject({ status: 403 })
  await ana.ask('api/accounts/github/given', { id: 70, projects: ['acme'] })
  expect(await olga.ask(API, chosen)).toMatchObject({ status: 200 })
  const seen = await leo.ask(API)
  expect(seen.json).toMatchObject({ isOwner: false, isAdmin: false })
  expect(await leo.ask(`${API}/publish`, {})).toMatchObject({ status: 200, json: { isNew: true } })
  expect(await new Person('eve@example.com').ask(`${API}/publish`, {})).toMatchObject({ status: 401 })

  expect((await olga.ask(`${API}/forget`, {})).json).toMatchObject({ place: null })

  // A new design in the place of an old one does not go where that one did.
  await olga.ask(API, chosen)
  await rm(join(folder, WEB), { recursive: true })
  expect((await olga.ask('api/home/create', { kind: 'app', name: 'Web', project: 'acme' })).json).toMatchObject({ path: 'acme/apps/web' })
  expect((await olga.ask(API)).json).toMatchObject({ place: null })
})

it('is published by an assistant only if an owner allows it', async () => {
  const ana = await setUpWithGitHub()
  const leo = await invite(ana, 'leo@example.com', 'editor')
  const { json: { token } } = await leo.ask('api/account/tokens', { name: 'Claude', project: 'acme' })
  const mcp = async (method: string, params: object = {}): Promise<any> => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
    return (await (await fetch(`${server.url}acme/apps/web/-/mcp`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()).result
  }
  const publish = async (): Promise<string> => (await mcp('tools/call', { name: 'publish' })).content[0].text
  expect((await mcp('tools/list')).tools.map(({ name }: { name: string }) => name)).toContain('publish')
  expect(await publish()).toContain('Choose first the repository')
  await ana.ask(API, chosen)
  expect(await publish()).toContain('An owner of the project can allow it')
  expect(await leo.ask(API, { ...chosen, assistants: true })).toMatchObject({ status: 403 })
  expect(github.pulls).toEqual([])

  expect((await ana.ask(API, { ...chosen, assistants: true })).json.place).toMatchObject({ assistants: true })
  expect(await publish()).toMatch(/^There is a new pull request: https:\/\/github\.com\/acme\/site\/pull\/1\n/)
  expect(await publish()).toContain('already has the design as it is now')
  expect(github.files('main')).toEqual([''])
  await ana.ask(API, { ...chosen, assistants: false })
  expect(await publish()).toContain('Assistants cannot publish')
})

it('has one connection, which an administrator makes', async () => {
  const ana = await setUp()
  const olga = await invite(ana, 'olga@example.com', 'owner')
  expect((await ana.ask(`${API}/repositories`)).json.error).toContain('not connected')
  expect(await olga.ask('api/accounts/github', {})).toMatchObject({ status: 403 })
  expect(await ana.ask('api/accounts/github', { organization: 'a/b' })).toMatchObject({ status: 400 })
  const { address, manifest } = (await ana.confirming('api/accounts/github', { organization: 'acme' })).json
  expect(address).toMatch(/^https:\/\/github\.com\/organizations\/acme\/settings\/apps\/new\?state=[\w-]{43}$/)
  const own = server.url.slice(0, -1)
  expect(JSON.parse(manifest)).toMatchObject({ redirect_url: `${own}/api/accounts/github/made`, public: true, default_permissions: { contents: 'write', pull_requests: 'write' } })
  expect((await ana.ask('')).headers.get('content-security-policy')).toContain('form-action https://github.com;')
  expect((await ana.ask('acme/apps/web/-/')).headers.get('content-security-policy')).toContain("form-action 'none'")

  // Only who asked for it can bring it, and once.
  const state = new URL(address).searchParams.get('state')
  expect(await ana.ask('api/accounts/github/made?code=one-code&state=other')).toMatchObject({ status: 403 })
  const made = await ana.ask(`api/accounts/github/made?code=one-code&state=${state}`)
  expect([made.status, made.headers.get('location')]).toEqual([303, 'https://github.com/apps/1sight-test/installations/new'])
  expect(await ana.ask(`api/accounts/github/made?code=one-code&state=${state}`)).toMatchObject({ status: 403 })
  const accounts = await ana.ask('api/accounts')
  expect(accounts.json.github).toEqual({ name: '1sight test', url: 'https://github.com/apps/1sight-test', isPublic: true })
  expect(accounts.text).not.toContain('PRIVATE KEY')

  expect((await ana.ask(API, { ...chosen, repository: 'acme/other' })).json.error).toContain('cannot use acme/other')
  expect((await ana.ask(API, chosen)).json).toMatchObject({ place: { with: 'app', branch: 'main' }, hasApp: true })
  // For that repository and no other.
  expect(github.asked.filter(({ path }) => path.endsWith('/access_tokens')).at(-1)!.body).toEqual({ repositories: ['site'] })
  await ana.confirming('api/accounts/github/remove', {})
  expect((await ana.ask(`${API}/publish`, {})).json.error).toContain('not connected with GitHub any more')
})

it('uses the accounts that an administrator lets in, each one for its projects', async () => {
  const ana = await setUpWithGitHub()
  const olga = await invite(ana, 'olga@example.com', 'owner')
  const GIVEN = 'api/accounts/github/given'
  const given = async () => (await ana.ask(GIVEN)).json
  // Who has the app is in from the beginning, for the administrators.
  expect(await given()).toEqual({ accounts: [{ id: 70, login: 'acme', projects: [], url: 'https://github.com/settings/installations/700' }], waiting: [], projects: ['acme'] })
  expect(await olga.ask(GIVEN)).toMatchObject({ status: 403 })
  expect(await olga.ask(GIVEN, { id: 70, projects: ['acme'] })).toMatchObject({ status: 403 })
  expect(await olga.ask(`${GIVEN}/remove`, { id: 70 })).toMatchObject({ status: 403 })
  const repositories = async (who: Person) => (await who.ask(`${API}/repositories`)).json
  expect([await repositories(ana), await repositories(olga)]).toEqual([['acme/site'], []])
  expect((await olga.ask(API, chosen)).json.error).toContain('cannot use acme/site')
  expect((await olga.ask(`${API}/repository?name=acme/site`)).json.error).toContain('cannot use acme/site')

  // Anybody can install the app, and that gives nothing to anybody.
  github.accounts.push({ id: 90, login: 'stranger' })
  expect((await given()).waiting).toEqual([{ id: 90, login: 'stranger' }])
  expect(await repositories(ana)).toEqual(['acme/site'])
  expect((await ana.ask(API, { ...chosen, repository: 'stranger/site' })).json.error).toContain('cannot use stranger/site')
  expect(await ana.ask(GIVEN, { id: 91 })).toMatchObject({ status: 422 })
  expect((await ana.confirming(GIVEN, { id: 90, projects: ['acme', 'nothing'] })).status).toBe(200)
  expect((await given()).accounts[1]).toMatchObject({ login: 'stranger', projects: ['acme'] })
  expect([await repositories(ana), await repositories(olga)]).toEqual([['acme/site', 'stranger/site'], ['stranger/site']])
  expect(await olga.ask(API, { ...chosen, repository: 'stranger/site' })).toMatchObject({ status: 200 })
  expect(await olga.ask(`${API}/publish`, {})).toMatchObject({ status: 200, json: { isNew: true } })

  // Another one with the same name later is not that one.
  github.accounts[1] = { id: 99, login: 'stranger' }
  expect((await olga.ask(`${API}/publish`, {})).json.error).toContain('cannot use stranger/site')
  github.accounts[1] = { id: 90, login: 'stranger' }
  // Without the project, what its owner chose stops, and what an administrator chose does not.
  expect((await ana.ask(GIVEN, { id: 90, projects: [] })).status).toBe(200)
  expect((await olga.ask(`${API}/publish`, {})).json.error).toContain('cannot use stranger/site')
  expect(await ana.ask(API, { ...chosen, repository: 'stranger/site' })).toMatchObject({ status: 200 })
  expect(await olga.ask(`${API}/publish`, {})).toMatchObject({ status: 200 })
  expect(await repositories(olga)).toEqual(['stranger/site'])
  expect(await olga.ask(API, { ...chosen, repository: 'stranger/site', to: 'src/other' })).toMatchObject({ status: 200 })
  expect(await olga.ask(`${API}/publish`, {})).toMatchObject({ status: 200 })

  expect((await ana.ask(`${GIVEN}/remove`, { id: 90 })).status).toBe(200)
  expect((await given()).waiting).toEqual([{ id: 90, login: 'stranger' }])
  expect((await olga.ask(`${API}/publish`, {})).json.error).toContain('cannot use stranger/site')
})

it('says what there is to choose in a repository', async () => {
  const ana = await setUpWithGitHub()
  const look = async () => (await ana.ask(`${API}/repository?name=acme/site`)).json
  expect(await look()).toEqual({ branch: 'main', branches: ['main'], directories: [], offered: { to: 'src/design', pages: 'src/pages', public: 'public' } })
  github.commit('main', { 'src/lib/a.ts': 'a', 'apps/web/src/pages/index.astro': 'a', '.github/workflows/a.yml': 'a' })
  github.git(['update-ref', 'refs/heads/next', 'main'])
  github.git(['update-ref', 'refs/heads/1sight/acme-web', 'main'])
  expect(await look()).toEqual({
    branch: 'main', branches: ['main', 'next'], directories: ['apps', 'apps/web', 'apps/web/src', 'apps/web/src/pages', 'src', 'src/lib'],
    offered: { to: 'apps/web/src/design', pages: 'apps/web/src/pages', public: 'apps/web/public' },
  })
  expect(await ana.ask(`${API}/repository?name=../x`)).toMatchObject({ status: 400 })
})

it('goes on with a token from before, until the design changes to the connection', async () => {
  const ana = await setUpWithGitHub()
  await ana.ask(API, chosen)
  const saved = (await ana.ask(API)).json.place
  const { DatabaseSync } = await import('node:sqlite')
  const database = new DatabaseSync(join(folder, 'all/.onesight/accounts.db'))
  const set = (name: string, value: string) => database.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?)').run(name, value)
  set('github.token:acme', 'good_token')
  const { by_admin: _, ...before } = saved
  set('github.place:acme/apps/web', JSON.stringify({ ...before, with: 'token' }))
  expect((await ana.ask(`${API}/publish`, {})).json).toMatchObject({ pull: { number: 1 }, isNew: true })
  expect(github.asked.at(-1)!.token).toBe('good_token')
  expect((await ana.ask(API)).text).not.toContain('good_token')
  expect((await ana.ask(API, { ...chosen, with: 'token', assistants: true })).json.place).toMatchObject({ with: 'token', assistants: true })

  // The pull request that was open is the same one, and the token goes.
  expect((await ana.ask(API, chosen)).json.place).toMatchObject({ with: 'app', pull: { number: 1 } })
  expect(database.prepare("SELECT count(*) AS count FROM settings WHERE name LIKE 'github.token:%'").get()).toEqual({ count: 0 })
  database.close()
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
