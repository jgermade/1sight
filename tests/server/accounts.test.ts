import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Browser } from './browser.js'
import { freePort, MailBox } from './mail.js'
import type { RunningServer } from './rust.js'
import { startServer } from './rust.js'

let folder: string
let port: number
let server: RunningServer & { readonly code: string | null }
const box = new MailBox()
const start = async (uploadsLast?: number) => { server = await startServer(join(folder, 'all'), port, join(folder, 'editor'), uploadsLast) }
const put = async (path: string, text: string): Promise<void> => {
  await mkdir(dirname(join(folder, path)), { recursive: true })
  await writeFile(join(folder, path), text)
}
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'onesight-accounts-'))
  box.received.length = 0
  await box.open()
  port = await freePort()
  for (const page of ['home', 'index', 'login']) await put(`editor/${page}.html`, `the page ${page}`)
  for (const name of ['acme', 'other']) {
    await put(`all/${name}/onesight.project.json`, '{}')
    await put(`all/${name}/brands/main/brand.json`, '{ "name": "Main" }')
    await put(`all/${name}/apps/web/onesight.json`, '{ "public": "public" }')
    await put(`all/${name}/apps/web/public/a.svg`, '<svg/>')
  }
  await put('all/loose/onesight.json', '{}')
  await start()
})
afterEach(async () => {
  await server.close()
  await box.close()
  await rm(folder, { recursive: true })
})

class Person extends Browser {
  constructor(email: string) { super(email, () => server.url, box) }
  async sees(): Promise<unknown> {
    const { json } = await this.ask('api/home')
    return [json.projects.map(({ path, role }: { path: string; role: string }) => `${path} ${role}`), json.entries.length]
  }
}
const mail = () => ({ host: '127.0.0.1', port: box.port, from: 'onesight@example.com', tls: 'none' })
/** The first administrator. */
async function setUp(): Promise<Person> {
  const ana = new Person('ana@example.com')
  expect(await ana.status('api/account/setup', { token: server.code, email: ' Ana@example.com', mail: mail() })).toBe(200)
  expect(await ana.status('api/account/setup/code', { token: server.code, code: await box.code(ana.email) })).toBe(200)
  return ana
}
const invite = async (by: Person, email: string, project: string, role: string): Promise<Person> => {
  expect((await by.ask('api/people', { project, email, role })).json).toEqual({ problem: null })
  expect(await box.next(email)).toContain(`${by.email} shares the project "${project}"`)
  return new Person(email).enter()
}

it('is set up once, by who started it', async () => {
  const ana = new Person('ana@example.com')
  expect((await ana.ask('api/account')).json).toEqual({ needsSetup: true })
  expect(await ana.status('api/account/setup', { token: 'wrong', email: ana.email, mail: mail() })).toBe(403)
  expect(await ana.ask('api/account/setup', { token: server.code, email: ana.email, mail: { ...mail(), port: 1 } })).toMatchObject({ status: 422, json: { error: expect.stringContaining('The mail server did not take the mail') } })
  expect(await ana.status('api/account/setup', { token: server.code, email: ana.email, mail: mail() })).toBe(200)
  const code = await box.code(ana.email)
  expect(await ana.status('api/account/setup/code', { token: server.code, code: code === '000000' ? '000001' : '000000' })).toBe(422)
  expect(await ana.status('api/account/setup/code', { token: 'wrong', code })).toBe(403)
  const { status, headers } = await ana.ask('api/account/setup/code', { token: server.code, code })
  expect([status, headers.get('set-cookie')]).toEqual([200, expect.stringMatching(/^onesight=[\w-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/)])
  expect((await ana.ask('api/account')).json).toEqual({ email: ana.email, isAdmin: true, passkeys: [], tokens: [] })
  expect(await ana.status('api/account/setup', { token: server.code, email: 'eve@example.com', mail: mail() })).toBe(409)

  // Only its user can read it, it is not for git, and it lasts.
  expect((await stat(join(folder, 'all/.onesight/accounts.db'))).mode & 0o777).toBe(0o600)
  expect(await readFile(join(folder, 'all/.onesight/.gitignore'), 'utf8')).toBe('*\n')
  await server.close()
  await start()
  expect([server.code, (await ana.ask('api/account')).json.email]).toEqual([null, ana.email])
})

it('gives nothing without an account', async () => {
  await setUp()
  const eve = new Person('eve@example.com')
  for (const path of ['', 'acme/apps/web/-/']) {
    const { status, headers } = await eve.ask(path)
    expect([status, headers.get('location')]).toEqual([303, `/login?next=${encodeURIComponent(`/${path}`)}`])
  }
  expect((await eve.ask('login')).text).toBe('the page login')
  for (const path of ['api/home', 'api/home/design?path=acme/apps/web', '@files/acme%2Fapps%2Fweb/a.svg', 'acme/apps/web/-/api/project', 'acme/apps/web/-/a.svg', 'nothing/-/api/project', 'api/accounts', 'api/people?project=acme']) {
    expect(await eve.status(path), path).toBe(401)
  }
  expect(await eve.status('acme/apps/web/-/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).toBe(401)
  expect(await eve.status('api/home/create', { kind: 'project', name: 'a' })).toBe(401)
  expect(await eve.status('api/home', undefined, { Cookie: 'onesight=a; onesight=b' })).toBe(401)

  // Nobody learns who has an account.
  expect(await eve.ask('api/account/code', { email: eve.email })).toMatchObject({ status: 200, text: '{}' })
  expect(await eve.ask('api/account/enter', { email: eve.email, code: '123456' })).toMatchObject({ status: 422, json: { error: 'That code is not right, or it expired.' } })
  expect(box.received).toEqual([])
  // Another site cannot ask with the session of somebody, nor by another name.
  const ana = await new Person('ana@example.com').enter()
  expect(await ana.status('api/account/leave', {}, { Origin: 'https://example.com' })).toBe(403)
  const byName = (host: string) => new Promise((done) => request({ port, host: '127.0.0.1', path: '/healthz-not', headers: { Host: host } }, (response) => { response.resume(); done(response.statusCode) }).end())
  expect([await byName(`localhost:${port}`), await byName(`127.0.0.1:${port}`)]).toEqual([401, 403])
})

it('takes a code once, and not after many attempts', async () => {
  await setUp()
  const ana = new Person('ana@example.com')
  const enter = (code: string) => ana.status('api/account/enter', { email: ana.email, code })
  await ana.ask('api/account/code', { email: ana.email })
  const first = await box.code(ana.email)
  expect([await enter(first), await enter(first)]).toEqual([200, 422])
  await ana.ask('api/account/code', { email: ana.email })
  const second = await box.code(ana.email)
  const wrong = second === '111111' ? '222222' : '111111'
  expect(await Promise.all(Array.from({ length: 5 }, () => enter(wrong)))).toEqual([422, 422, 422, 422, 422])
  expect(await enter(second)).toBe(422)
  for (let count = 0; count < 3; count++) expect(await ana.status('api/account/code', { email: ana.email })).toBe(200)
  expect(await ana.status('api/account/code', { email: ana.email })).toBe(429)

  expect(await ana.status('api/home')).toBe(200)
  const { cookie } = ana
  await ana.ask('api/account/leave', {})
  ana.cookie = cookie
  expect(await ana.status('api/home')).toBe(401)
})

it('lets each one do what their role says', async () => {
  const ana = await setUp()
  expect(await ana.sees()).toEqual([['acme owner', ' owner', 'other owner'], 5])
  const leo = await invite(ana, 'leo@example.com', 'acme', 'owner')
  const sam = await invite(leo, 'sam@example.com', 'acme', 'editor')
  expect([await leo.sees(), await sam.sees()]).toEqual([[['acme owner'], 2], [['acme editor'], 2]])

  // Nothing of what is not theirs, as if it was not there.
  for (const path of ['other/apps/web/-/', 'other/apps/web/-/api/project', 'loose/-/api/project', '@files/other%2Fapps%2Fweb/a.svg', 'api/home/design?path=other/apps/web', 'acme%2F..%2Fother/apps/web/-/api/project']) {
    expect([await ana.status(path) === 200 || path.includes('..'), await sam.status(path)], path).toEqual([true, 404])
    // Also after somebody else opened it.
    expect(await leo.status(path), path).toBe(404)
  }
  for (const [path, body] of [
    ['create', { kind: 'app', name: 'a', project: 'other' }], ['create', { kind: 'app', name: 'a' }], ['rename', { kind: 'app', path: 'other/apps/web', name: 'a' }],
    ['remove', { kind: 'app', path: 'loose' }], ['remove', { kind: 'project', path: 'other' }], ['rename', { kind: 'project', path: '', name: 'a' }],
  ] as const) expect(await leo.status(`api/home/${path}`, body), JSON.stringify(body)).toBe(404)
  expect([await leo.status('api/people?project=other'), await leo.status('api/people?project='), await leo.status('api/accounts'), await leo.status('api/accounts', { email: leo.email, isAdmin: true })]).toEqual([403, 403, 403, 403])
  expect(await leo.status('api/people', { project: 'other', email: leo.email, role: 'owner' })).toBe(403)
  expect(await leo.status('api/home/create', { kind: 'project', name: 'Mine' })).toBe(403)

  // An editor works in the project, and an owner also decides about it.
  expect((await sam.ask('acme/apps/web/-/api/project')).json.self.name).toBe('web')
  expect((await sam.ask('@files/acme%2Fapps%2Fweb/a.svg')).text).toBe('<svg/>')
  expect((await sam.ask('api/home/create', { kind: 'app', name: 'Shop', project: 'acme', brand: 'acme/brands/main' })).json.url).toBe('acme/apps/shop/-/')
  expect((await sam.ask('api/home/create', { kind: 'app', name: 'B', project: 'acme', brand: 'other/brands/main' })).status).toBe(422)
  expect([await sam.status('api/home/rename', { kind: 'project', path: 'acme', name: 'A' }), await sam.status('api/people?project=acme'), await sam.status('api/people', { project: 'acme', email: sam.email, role: 'owner' })]).toEqual([403, 403, 403])
  expect(await leo.status('api/home/rename', { kind: 'project', path: 'acme', name: 'Acme & co' })).toBe(200)
  const { json: { id } } = await sam.ask('api/home/remove', { kind: 'app', path: 'acme/apps/shop' })
  const zoe = await invite(ana, 'zoe@example.com', 'other', 'owner')
  expect([await zoe.status('api/home/restore', { id }), await sam.status('api/home/restore', { id })]).toEqual([404, 200])

  // A role counts from the moment that it changes.
  await leo.ask('api/people', { project: 'acme', email: sam.email, role: null })
  expect([await sam.sees(), await sam.status('acme/apps/web/-/api/project')]).toEqual([[[], 0], 404])
  expect((await leo.ask('api/people?project=acme')).json).toEqual([{ email: leo.email, role: 'owner' }])
})

it('does not give a new project the people of an old one', async () => {
  const ana = await setUp()
  expect((await ana.ask('api/home/create', { kind: 'project', name: 'New' })).json.path).toBe('new')
  const leo = await invite(ana, 'leo@example.com', 'new', 'owner')
  const { json: { id } } = await leo.ask('api/home/remove', { kind: 'project', path: 'new' })
  expect([await leo.status('api/home/restore', { id }), await leo.sees()]).toEqual([200, [['new owner'], 0]])
  await leo.ask('api/home/remove', { kind: 'project', path: 'new' })
  await ana.ask('api/home/create', { kind: 'project', name: 'New' })
  expect(await leo.sees()).toEqual([[], 0])
})

it('has tokens for the MCP server of one project', async () => {
  const ana = await setUp()
  const leo = await invite(ana, 'leo@example.com', 'acme', 'editor')
  await leo.ask('api/people', {})
  const { json: { token } } = await leo.ask('api/account/tokens', { name: 'Claude', project: 'acme' })
  expect(token).toMatch(/^onesight_[\w-]{43}$/)
  expect(await leo.status('api/account/tokens', { name: 'Claude', project: 'other' })).toBe(403)
  const program = new Person('')
  const list = (path: string, given = token) => program.status(path, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Authorization: `Bearer ${given}` })
  expect([await list('acme/apps/web/-/mcp'), await list('other/apps/web/-/mcp'), await list('acme/apps/web/-/mcp', `${token}a`), await list('loose/-/mcp')]).toEqual([200, 404, 401, 404])
  expect([await program.status('api/home', undefined, { Authorization: `Bearer ${token}` }), await list('acme/apps/web/-/api/undo')]).toEqual([401, 401])

  const { json: { tokens } } = await leo.ask('api/account')
  expect(tokens).toMatchObject([{ name: 'Claude', project: 'acme', used: expect.any(Number) }])
  // Only its person can delete it, and it is worth what they are.
  await ana.ask('api/account/tokens/remove', { id: tokens[0].id })
  expect(await list('acme/apps/web/-/mcp')).toBe(200)
  await ana.ask('api/people', { project: 'acme', email: leo.email, role: null })
  expect(await list('acme/apps/web/-/mcp')).toBe(404)
  await ana.ask('api/people', { project: 'acme', email: leo.email, role: 'editor' })
  await leo.ask('api/account/tokens/remove', { id: tokens[0].id })
  expect(await list('acme/apps/web/-/mcp')).toBe(401)
})

it('takes the files that an assistant sends, each in its own address', async () => {
  const ana = await setUp()
  const { json: { token } } = await ana.confirming('api/account/tokens', { name: 'Claude', project: 'acme' })
  const add = async (given: object): Promise<string> => {
    const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'add_file', arguments: given } }
    const { json } = await new Person('').ask('acme/apps/web/-/mcp', message, { Authorization: `Bearer ${token}` })
    return json.result.content.map(({ text }: { text: string }) => text).join('\n')
  }
  // More than what goes in a message, with the same command that it gives.
  const photo = Buffer.alloc(6_000_000, 7)
  Buffer.from([0xff, 0xd8, 0xff]).copy(photo)
  await writeFile(join(folder, 'My photo.jpg'), photo)
  const said = await add({ name: 'My photo.jpg' })
  const command = said.split('\n').find((line) => line.startsWith('curl '))!
  expect(command).toContain(`${server.url}acme/apps/web/-/upload/`)
  const send = (): Promise<string> => new Promise((done) => { execFile('sh', ['-c', command], { cwd: folder }, (_, out) => { done(out) }) })
  expect(JSON.parse(await send())).toEqual({ url: '/images/my-photo.jpg' })
  expect((await readFile(join(folder, 'all/acme/apps/web/public/images/my-photo.jpg'))).equals(photo)).toBe(true)
  expect(await send()).toContain('That address was used, or it expired')

  // What is wrong can be sent again, and nobody guesses an address.
  const address = /'(http[^']+)'/.exec(await add({ name: 'inter.woff2' }))![1]!
  const post = async (to: string, body: string): Promise<[number, string]> => {
    const answer = await fetch(to, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body })
    return [answer.status, await answer.text()]
  }
  expect(await post(address, '<script>')).toEqual([422, expect.stringContaining('does not have what its name says')])
  expect(await post(address, 'wOF2 and more')).toEqual([200, '{"url":"/fonts/inter.woff2"}'])
  expect((await post(address.replace(/[^/]+$/, 'other'), 'wOF2'))[0]).toBe(404)
  expect((await post(address.replace('acme', 'other'), 'wOF2'))[0]).toBe(404)
  expect(await add({ name: 'page.html', content: '<html></html>' })).toContain('is not an image that a page can show')
  expect(await add({ name: 'logo.svg', content: '<svg xmlns="http://www.w3.org/2000/svg"/>' })).toContain('/images/logo.svg')
})

it('takes a file with any token or none, because only its address counts', async () => {
  const ana = await setUp()
  const { json: { token } } = await ana.confirming('api/account/tokens', { name: 'Claude', project: 'acme' })
  const mine = { Authorization: `Bearer ${token}` }
  const address = async (): Promise<string> => {
    const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'add_file', arguments: { name: 'a.woff2' } } }
    const { json } = await new Person('').ask('acme/apps/web/-/mcp', message, mine)
    return /'(http[^']+)'/.exec(json.result.content[0].text)![1]!
  }
  const send = async (to: string, headers: Record<string, string>, method = 'POST'): Promise<number> => {
    const body = method === 'POST' ? { body: `wOF2 ${to}` } : {}
    return (await fetch(to, { method, headers: { 'Content-Type': 'application/octet-stream', ...headers }, ...body })).status
  }
  for (const headers of [{}, mine, { Authorization: 'Bearer onesight_invented' }, { Authorization: 'Basic YTpi' }]) {
    const to = await address()
    // Asking for it is not sending it, and does not use it.
    expect(await send(to, headers, 'GET')).toBe(404)
    expect(await send(to, headers)).toBe(200)
    expect(await send(to, headers)).toBe(404)
  }
  // The token gives nothing there, nor out of the MCP server.
  const to = await address()
  expect(await send(to.replace(/[^/]+$/, 'other'), mine)).toBe(404)
  expect(await send(to.replace('acme/apps/web', 'acme/brands/main'), mine)).toBe(404)
  for (const path of ['acme/apps/web/-/api/project', 'acme/apps/web/-/api/images', 'acme/apps/web/-/uploads/x', 'api/home', '']) {
    expect(await send(server.url + path, mine)).toBe(401)
  }
  await server.close()
  await start(300)
  const late = await address()
  await new Promise((done) => setTimeout(done, 400))
  expect(await send(late, mine)).toBe(404)
})

it('lets only who can change an app declare its fonts', async () => {
  const ana = await setUp()
  const leo = await invite(ana, 'leo@example.com', 'acme', 'editor')
  const { json: { token } } = await leo.ask('api/account/tokens', { name: 'Claude', project: 'acme' })
  const change = async (path: string): Promise<number> => {
    const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'set_margin', arguments: { margin: 0 } } }
    return new Person('').status(`${path}/-/mcp`, message, { Authorization: `Bearer ${token}` })
  }
  const settings = (path: string): Promise<string> => readFile(join(folder, 'all', path, 'onesight.json'), 'utf8')
  expect([await change('acme/apps/web'), await change('other/apps/web')]).toEqual([200, 404])
  expect(JSON.parse(await settings('acme/apps/web'))).toEqual({ public: 'public', margin: 0 })
  expect(await settings('other/apps/web')).toBe('{ "public": "public" }')
  await writeFile(join(folder, 'all/acme/apps/web/onesight.json'), '{}')
  await ana.ask('api/people', { project: 'acme', email: leo.email, role: null })
  expect(await change('acme/apps/web')).toBe(404)
  expect(await settings('acme/apps/web')).toBe('{}')
})

it('is managed by its administrators', async () => {
  const ana = await setUp()
  const leo = await invite(ana, 'leo@example.com', 'acme', 'editor')
  expect(await ana.status('api/accounts/remove', { email: ana.email })).toBe(422)
  expect(await ana.status('api/accounts', { email: ana.email, isAdmin: false })).toBe(422)
  expect((await ana.confirming('api/accounts', { email: leo.email, isAdmin: true })).status).toBe(200)
  expect(await leo.status('api/home/create', { kind: 'project', name: 'Mine' })).toBe(200)
  const { json, text } = await leo.ask('api/accounts')
  expect(json).toEqual({ accounts: [{ email: ana.email, isAdmin: true, projects: [] }, { email: leo.email, isAdmin: true, projects: ['acme'] }], mail: { ...mail(), username: '' }, github: null, confirm: 'both' })
  expect(text).not.toContain('password')
  // The mail server changes only if it works.
  expect((await leo.confirming('api/accounts/mail', { ...mail(), port: 1 })).status).toBe(422)
  // What did not work can be tried again without confirming it again.
  expect(await leo.status('api/accounts/mail', { ...mail(), from: 'design@example.com' })).toBe(200)
  expect(await box.next(leo.email)).toContain('From: design@example.com')
  // The others know it, by the mail that there was before.
  const told = await box.next(ana.email, 'leo@example.com did this')
  expect(told).toContain('From: onesight@example.com')
  expect(told).toContain('Send the mail of 1sight with 127.0.0.1')
  expect((await leo.confirming('api/accounts/remove', { email: ana.email })).status).toBe(200)
  expect(await ana.status('api/home')).toBe(401)
  expect(await box.next(ana.email, 'Delete the account ana@example.com')).toContain('leo@example.com did this')
})

it('asks administrators to confirm what outlasts a session or leaves others out', async () => {
  const ana = await setUp()
  const leo = await invite(ana, 'leo@example.com', 'acme', 'editor')
  await ana.confirming('api/accounts', { email: leo.email, isAdmin: true })
  const isAdmin = async (person: Person): Promise<boolean> => (await person.ask('api/account')).json.isAdmin
  const token = { name: 'Claude', project: 'acme' }

  // Nothing is done until then, and what is confirmed is only that, in that session, and once.
  for (const [path, body, what] of [
    ['api/accounts', { email: leo.email, isAdmin: false }, 'Stop leo@example.com from being an administrator'],
    ['api/accounts/remove', { email: leo.email }, 'Delete the account leo@example.com'],
    ['api/account/tokens', token, 'Create a token for the project "acme"'],
    ['api/accounts/github', { organization: 'acme' }, 'Connect 1sight with an app of GitHub of acme'],
    ['api/accounts/github/remove', {}, 'Disconnect 1sight from its app of GitHub'],
  ] as const) expect(await ana.ask(path, body), path).toMatchObject({ status: 403, json: { confirm: { what } } })
  expect([await isAdmin(leo), (await ana.ask('api/account')).json.tokens]).toEqual([true, []])
  const { json: { confirm: { id } } } = await ana.ask('api/account/tokens', token)
  expect(await leo.status('api/account/confirm/start', { id, by: 'email' })).toBe(422)
  expect(await ana.status('api/account/confirm/start', { id, by: 'email' })).toBe(200)
  const code = await box.confirmation(ana.email)
  expect(await leo.status('api/account/confirm', { id, code })).toBe(422)
  expect(await ana.status('api/account/confirm', { id, code: code === '111111' ? '222222' : '111111' })).toBe(422)
  expect(await ana.status('api/account/confirm', { id, code })).toBe(200)
  expect(await ana.status('api/accounts/remove', { email: leo.email })).toBe(403)
  expect(await ana.status('api/account/tokens', { ...token, project: 'other' })).toBe(403)
  expect((await ana.ask('api/account/tokens', token)).json.token).toMatch(/^onesight_/)
  expect(await ana.status('api/account/tokens', token)).toBe(403)
  // Its name goes in a mail, so it is one that is there.
  expect(await ana.status('api/account/tokens', { ...token, project: 'Win a prize' })).toBe(422)

  // To leave, or to take away a token, nothing is confirmed.
  const [{ id: created }] = (await ana.ask('api/account')).json.tokens
  expect(await ana.status('api/account/tokens/remove', { id: created })).toBe(200)

  // The others are told, also who is not an administrator any more. Who confirmed it with a code knows it.
  expect(await box.next(leo.email, 'Create a token')).toContain('ana@example.com did this')
  expect((await ana.confirming('api/accounts', { email: leo.email, isAdmin: false })).status).toBe(200)
  expect(await box.next(leo.email, 'Stop leo@example.com')).toContain('ana@example.com did this')
  expect(await isAdmin(leo)).toBe(false)
  expect(box.received.filter(({ to, text }) => to === ana.email && text.includes('did this'))).toEqual([])
  // Who is not an administrator confirms nothing for a token.
  expect(await leo.status('api/account/tokens', token)).toBe(200)
})

it('gives a few attempts to confirm, and lets who has the terminal go on without it', async () => {
  const ana = await setUp()
  const token = { name: 'Claude', project: 'acme' }
  const { json: { confirm: { id } } } = await ana.ask('api/account/tokens', token)
  // It was not sent yet, and there is no passkey to use.
  expect(await ana.status('api/account/confirm', { id, code: '123456' })).toBe(422)
  expect(await ana.status('api/account/confirm/start', { id, by: 'passkey' })).toBe(403)
  await ana.ask('api/account/confirm/start', { id, by: 'email' })
  const code = await box.confirmation(ana.email)
  // The code to confirm is not one to enter.
  expect(await ana.status('api/account/enter', { email: ana.email, code })).toBe(422)
  const wrong = code === '111111' ? '222222' : '111111'
  for (let count = 0; count < 5; count++) expect(await ana.status('api/account/confirm', { id, code: wrong })).toBe(422)
  expect(await ana.status('api/account/confirm', { id, code })).toBe(422)
  expect(await ana.status('api/account/tokens', token)).toBe(403)

  // Without a passkey, nobody can ask for one always.
  expect((await ana.ask('api/accounts/confirm', { confirm: 'passkey' })).json.error).toContain('Add a passkey to your account first')
  expect((await ana.confirming('api/accounts/confirm', { confirm: 'email' })).status).toBe(200)
  expect((await ana.ask('api/accounts')).json.confirm).toBe('email')

  const program = fileURLToPath(new URL('../../rust/target/debug/onesight', import.meta.url))
  const { stdout } = await promisify(execFile)(program, [join(folder, 'all'), '--no-confirm'])
  expect(stdout).toContain('Nothing has to be confirmed for ten minutes.')
  expect(await ana.status('api/account/tokens', token)).toBe(200)
  // The administrators are told all the same.
  expect(await box.next(ana.email, 'ana@example.com did this')).toContain('Create a token for the project "acme"')
  await expect(promisify(execFile)(program, [join(folder, 'editor'), '--no-confirm'])).rejects.toThrow('has no accounts')
})

it('keeps a project inside another one from reaching it', async () => {
  // The directory of the server is a project too, as after giving it a name.
  await put('all/onesight.project.json', '{ "name": "All" }')
  await put('all/repo/.git/HEAD', '')
  await put('all/repo/onesight.json', '{ "public": "../acme/apps/web/public" }')
  const leo = await invite(await setUp(), 'leo@example.com', 'repo', 'editor')
  expect((await leo.ask('repo/-/api/project')).json.site.problems).toEqual([expect.stringContaining('is outside')])
  expect([await leo.status('repo/-/a.svg'), await leo.status('@files/repo/a.svg')]).toEqual([404, 404])
})
