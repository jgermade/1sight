import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import vue from '@vitejs/plugin-vue'
import { build, type PluginOption } from 'vite'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { loadProject } from './rust.js'

/* What `onesight create` starts can be built, with the packages that it asks for. What it asks is in `rust/server/tests/create.rs`. */

const run = promisify(execFile)
const program = fileURLToPath(new URL('../../rust/target/debug/onesight', import.meta.url))
const repository = fileURLToPath(new URL('../..', import.meta.url))
const asked: Record<string, string> = {}
let root: string
beforeAll(async () => {
  // Inside the repository, where the packages are found.
  await mkdir(join(repository, '.tmp'), { recursive: true })
  root = await realpath(await mkdtemp(join(repository, '.tmp/create-')))
  delete process.env.BASE_URL
})
afterAll(() => rm(root, { recursive: true, force: true }))

async function create(name: string, ...options: string[]): Promise<{ directory: string; output: string }> {
  const { stdout } = await run(program, ['create', name, '--no-install', ...options], { cwd: root })
  const directory = join(root, name)
  const { dependencies, devDependencies } = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  Object.assign(asked, dependencies, devDependencies)
  return { directory, output: stdout }
}

it('starts a website in several languages', async () => {
  const { directory, output } = await create('my-site', '--languages', 'es,en,fr')
  // The first texts are in English.
  expect(output).toContain('fr: 18 texts are not translated')
  expect(output).not.toMatch(/en: |example|error/)
  expect((await loadProject(join(directory, 'design'))).content?.pending?.en).toBeUndefined()
  const { build } = await import('astro')
  await build({ root: directory, logLevel: 'error', devToolbar: { enabled: false }, vite: { resolve: { noExternal: ['cookie'] } } } as Parameters<typeof build>[0])
  const home = await readFile(join(directory, 'dist/index.html'), 'utf8')
  expect(home).toContain('<html lang="es">')
  expect(home).toMatch(/<strong[^>]*>my-site<\/strong>/)
  expect(home).toMatch(/<a [^>]*href="\/about\/"[^>]*>See another page/)
  expect(existsSync(join(directory, 'dist/en/about/index.html'))).toBe(true)
}, 60_000)

it.each<[string, PluginOption[]]>([['vue', [vue()]], ['react', []], ['svelte', [svelte({ configFile: false })]]])('starts an application in %s', async (framework, plugins) => {
  const { directory, output } = await create(`${framework}-app`, '--with', framework)
  expect(output).not.toMatch(/example|error|not translated/)
  await build({ root: directory, configFile: false, logLevel: 'error', plugins })
  const assets = await readdir(join(directory, 'dist/assets'))
  const styles = await readFile(join(directory, 'dist/assets', assets.find((name) => name.endsWith('.css'))!), 'utf8')
  expect(styles).toContain('--color-accent')
  expect(await readFile(join(directory, 'vite.config.js'), 'utf8')).toContain(`plugins: [${framework}()]`)
}, 60_000)

it('starts only components, in any framework', async () => {
  for (const framework of ['astro', 'jq79']) {
    const { directory } = await create(`${framework}-parts`, '--kind', 'components', '--with', framework)
    expect(await readdir(join(directory, 'src/design/feature-card'))).toContain(framework === 'jq79' ? 'feature-card.html' : 'feature-card.astro')
    expect(existsSync(join(directory, 'index.html'))).toBe(false)
  }
})

it('asks for the versions that are tested here', async () => {
  const { devDependencies } = JSON.parse(await readFile(join(repository, 'package.json'), 'utf8'))
  const { '1sight': tool, '@vitejs/plugin-react': _, ...rest } = asked
  expect(devDependencies).toMatchObject(rest)
  expect(Object.keys(rest)).toHaveLength(11)
  expect((await run(program, ['--version'])).stdout.trim()).toBe(`onesight ${tool!.slice(1)}`)
})
