import type { ChildProcess } from 'node:child_process'
import { execFile, spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Browser } from './browser.js'
import { Cluster } from './cluster.js'
import { freePort, MailBox } from './mail.js'
import type { RunningServer } from './rust.js'

/* The three parts of an update, with a false cluster, a false helm and a false cosign. */

const program = fileURLToPath(new URL('../../rust/target/debug/onesight', import.meta.url))
const VERSION = /^version = "(.+)"/m.exec(await readFile(new URL('../../rust/Cargo.toml', import.meta.url), 'utf8'))![1]!
const cluster = new Cluster()
const box = new MailBox()
let address: string
let folder: string
let server: RunningServer & { readonly code: string | null }
let startServer: typeof import('./rust.js').startServer
let running: ChildProcess[] = []
const inCluster = () => ({ ONESIGHT_KUBERNETES: address, ONESIGHT_UPDATE_NAMESPACE: 'design', ONESIGHT_UPDATE_NAME: cluster.name })
beforeAll(async () => {
  address = await cluster.open()
  // The program that the tests call starts with it.
  Object.assign(process.env, inCluster(), { ONESIGHT_RELEASES: `${address}/releases`, ONESIGHT_UPDATE_CHECK: 'on' })
  ;({ startServer } = await import('./rust.js'))
})
afterAll(() => cluster.close())
beforeEach(async () => {
  cluster.clear()
  folder = await mkdtemp(join(tmpdir(), 'onesight-updates-'))
  box.received.length = 0
  await box.open()
  for (const page of ['home', 'index', 'login']) await put(`editor/${page}.html`, page)
  await put('all/acme/onesight.project.json', '{}')
  server = await startServer(join(folder, 'all'), await freePort(), join(folder, 'editor'))
})
afterEach(async () => {
  for (const started of running) started.kill()
  running = []
  await server.close()
  await box.close()
  await rm(folder, { recursive: true })
})
async function put(path: string, text: string): Promise<void> {
  await mkdir(join(folder, path, '..'), { recursive: true })
  await writeFile(join(folder, path), text)
}
const person = (email: string): Browser => new Browser(email, () => server.url, box)
const version = async (who: Browser): Promise<any> => (await who.ask('api/accounts/version')).json
/** With what it knows already, because who looks does not wait for GitHub. */
async function setUp(): Promise<Browser> {
  const ana = await person('ana@example.com').setUp(server.code)
  await ana.ask('api/accounts/version?check')
  return ana
}

/** The program of the updater, with a Job as the one of the chart. */
function startUpdater(): void {
  const job = { apiVersion: 'batch/v1', kind: 'Job', metadata: { name: cluster.name }, spec: { template: { spec: { containers: [{ args: ['install-update'], env: [] }] } } } }
  running.push(spawn(program, ['updater'], { env: { ...process.env, ONESIGHT_UPDATE_JOB: JSON.stringify(job) }, stdio: 'ignore' }))
}
const DIGEST = `sha256:${'0a'.repeat(32)}`
/** What `helm` and `cosign` do. They write each call in `calls`. */
async function having({ values = '{}', published = '999.0.0', cosign = '', upgrade = '' } = {}): Promise<void> {
  const helm = `case "$*" in
    *"get values"*) echo '${values}' ;;
    *pull*) echo "Digest: ${DIGEST}" ;;
    *"show chart"*) echo "version: ${published}" ;;
    *upgrade*) ${upgrade || ':'} ;;
  esac`
  for (const [name, code] of [['helm', helm], ['cosign', cosign || ':']] as const) {
    await put(`bin/${name}`, `#!/bin/sh\necho "${name} $*" >>'${folder}/calls'\n${code}\n`)
    await chmod(join(folder, 'bin', name), 0o755)
  }
}
/** Runs the Job, with the variables that the updater gave to it. */
async function runJob(job: any): Promise<number> {
  const given = Object.fromEntries(job.spec.template.spec.containers[0].env.map(({ name, value }: { name: string; value: string }) => [name, value]))
  const env = { ...process.env, ...given, PATH: `${folder}/bin:${process.env['PATH']}`, ONESIGHT_UPDATE_RELEASE: 'mine', ONESIGHT_UPDATE_CHART: 'ghcr.io/jgermade/charts/onesight' }
  return new Promise((done) => { execFile(program, job.spec.template.spec.containers[0].args, { env }, (error) => done(typeof error?.code === 'number' ? error.code : 0)) })
}
const calls = async (): Promise<string[]> => (await readFile(join(folder, 'calls'), 'utf8')).trim().split('\n')
const until = (check: () => unknown) => expect.poll(check, { timeout: 12_000, interval: 50 })

it('tells only administrators that there is a new version', async () => {
  const ana = await person('ana@example.com').setUp(server.code)
  // The first who looks makes it ask, and does not wait.
  await until(async () => (await ana.ask('api/home')).json.account.newer).toBe('999.0.0')
  expect(await version(ana)).toMatchObject({ version: VERSION, newer: '999.0.0', isChecked: true, canInstall: true, progress: null, problem: null, notes: expect.stringMatching(/\/tag\/v999\.0\.0$/) })
  expect(cluster.looks).toBe(1)
  await ana.ask('api/people', { project: 'acme', email: 'leo@example.com', role: 'owner' })
  await box.next('leo@example.com')
  const leo = await person('leo@example.com').enter()
  expect((await leo.ask('api/home')).json.account.newer).toBe(null)
  expect([await leo.status('api/accounts/version'), await leo.status('api/accounts/version/install', { version: '999.0.0' })]).toEqual([403, 403])
  // The same one, one of before or one to try are not news.
  for (const latest of [VERSION, '0.0.1']) {
    cluster.latest = latest
    expect((await ana.ask('api/accounts/version?check')).json).toMatchObject({ newer: null, problem: null })
  }
  cluster.latest = '999.0.0-rc.1'
  expect((await ana.ask('api/accounts/version?check')).json.problem).toContain('did not say which version')
})

it('installs a version that an administrator confirms', async () => {
  const ana = await setUp()
  await having()
  // Only the one that is out.
  expect(await ana.status('api/accounts/version/install', { version: '999.1.0' })).toBe(422)
  expect((await ana.ask('api/accounts/version/install', { version: '999.0.0' })).json.confirm.what).toBe('Update 1sight to 999.0.0')
  expect(cluster.data).toEqual({})
  expect((await ana.confirming('api/accounts/version/install', { version: '999.0.0' })).status).toBe(200)
  expect(JSON.parse(cluster.data['wanted']!)).toMatchObject({ id: expect.stringMatching(/^[0-9a-f]{16}$/), version: '999.0.0' })
  expect((await version(ana)).progress).toMatchObject({ version: '999.0.0', phase: 'waiting' })
  expect(JSON.parse(await readFile(join(folder, 'all/.onesight/accounts.db.update.json'), 'utf8'))).toMatchObject({ from: VERSION })
  // One at a time.
  expect((await ana.confirming('api/accounts/version/install', { version: '999.0.0' })).json.error).toContain('going on already')

  startUpdater()
  await until(() => cluster.jobs.length).toBe(1)
  const { id } = JSON.parse(cluster.data['wanted']!)
  expect(cluster.jobs[0]).toMatchObject({ metadata: { name: `${cluster.name}-${id}` }, spec: { template: { spec: { containers: [{ args: ['install-update'] }] } } } })
  expect((await version(ana)).progress.phase).toBe('running')

  expect(await runJob(cluster.jobs[0])).toBe(0)
  expect((await version(ana)).progress).toEqual({ version: '999.0.0', phase: 'done', message: 'Updated to 999.0.0.' })
  // What was checked is what is installed, and not what its version points to later.
  const made = await calls()
  const exact = `ghcr.io/jgermade/charts/onesight@${DIGEST}`
  expect(made.map((call) => /^\w+( --namespace design)?( \w+)/.exec(call)![0])).toEqual(['helm --namespace design get', 'helm --namespace design pull', 'cosign verify', 'helm --namespace design show', 'helm --namespace design upgrade'])
  expect(made[2]).toContain('/release\\.yml@refs/(heads/main|tags/v999\\.0\\.0)$')
  expect(made[2]).toMatch(new RegExp(`${exact}$`))
  expect(made[4]).toContain(`upgrade mine oci://${exact} --reset-then-reuse-values --rollback-on-failure`)
  // The updater does not take it again.
  await new Promise((done) => setTimeout(done, 5500))
  expect(cluster.jobs.length).toBe(1)
}, 30_000)

it('says why the updater could not start it', async () => {
  const ana = await setUp()
  cluster.isClosed = true
  await ana.confirming('api/accounts/version/install', { version: '999.0.0' })
  startUpdater()
  await until(() => cluster.said?.phase).toBe('failed')
  expect((await version(ana)).progress).toMatchObject({ phase: 'failed', message: expect.stringContaining('jobs.batch is forbidden') })
  // And then it can be tried again.
  cluster.isClosed = false
  expect((await ana.confirming('api/accounts/version/install', { version: '999.0.0' })).status).toBe(200)
}, 20_000)

describe('the Job', () => {
  const job = (wanted: string) => ({ spec: { template: { spec: { containers: [{ args: ['install-update'], env: [{ name: 'ONESIGHT_UPDATE_ID', value: '0123456789abcdef' }, { name: 'ONESIGHT_UPDATE_VERSION', value: wanted }] }] } } } })
  it.each([
    ['what 1sight did not sign', { cosign: 'echo "no matching signatures" >&2; exit 1' }, '999.0.0', 'no matching signatures'],
    ['another version with that name', { published: '0.1.0' }, '999.0.0', 'is another version'],
    ['over an image of the user', { values: '{"image":{"tag":"mine"},"password":"secret"}' }, '999.0.0', 'its own image.tag'],
    ['one of before', {}, '0.0.1', 'not a version newer'],
  ])('does not install %s', async (_, given, wanted, why) => {
    await having(given)
    expect(await runJob(job(wanted))).toBe(1)
    expect(cluster.said).toMatchObject({ id: '0123456789abcdef', phase: 'failed', message: expect.stringContaining(why) })
    expect(cluster.said!.message).not.toContain('secret')
    expect((await calls().catch(() => [])).join('\n')).not.toContain('upgrade')
  })
  it('says that helm undid it', async () => {
    await having({ upgrade: 'echo "UPGRADE FAILED: release mine failed, and has been rolled back" >&2; exit 1' })
    expect(await runJob(job('999.0.0'))).toBe(1)
    expect(cluster.said).toMatchObject({ phase: 'failed', message: expect.stringContaining('has been rolled back') })
  })
})
