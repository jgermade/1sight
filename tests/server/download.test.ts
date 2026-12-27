import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { startHttp } from './rust.js'
import type { RunningServer } from './rust.js'

let root: string
let server: RunningServer
const put = async (path: string, content: string | Buffer): Promise<void> => {
  await mkdir(dirname(join(root, path)), { recursive: true })
  await writeFile(join(root, path), content)
}
const IMAGE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 254, 1])
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'onesight-download-'))
  await put('site/package.json', '{}')
  await put('site/public/año nuevo.png', IMAGE)
  await put('site/public/unused.png', IMAGE)
  await put('site/design/onesight.json', '{ "public": "../public", "export": { "astro": { "to": "../src/ui", "as": "web" }, "vue": {} } }')
  await put('site/design/home/home.html', '<template view="home" props="title: string"><main><img src="/a%C3%B1o%20nuevo.png" alt=""><h1>{title}</h1></main></template>\n')
  await put('site/design/home/home.fixtures.json', '{ "default": { "props": { "title": "Example" } } }')
  await put('site/design/views.json', '{ "start": "home", "views": { "home": { "title": "Home", "path": "/" } } }')
  await put('site/src/ui/home/home.code.ts', 'export const load = () => ({ title: "Mine" })\n')
  server = await startHttp(join(root, 'site/design'), { port: 0, editorDirectory: root })
})
afterEach(async () => {
  await server.close()
  await rm(root, { recursive: true })
})
const download = (target: string) => fetch(`${server.url}api/download?target=${target}`)
const unzip = async (target: string): Promise<{ files: string[]; read: (path: string) => Buffer }> => {
  const answer = await download(target)
  expect([answer.status, answer.status === 200 ? answer.headers.get('content-type') : await answer.text()]).toEqual([200, 'application/zip'])
  const file = join(root, `${target}.zip`)
  await writeFile(file, Buffer.from(await answer.arrayBuffer()))
  // It says if something in it is not right.
  const out = join(root, target)
  execFileSync('unzip', ['-q', file, '-d', out])
  const files = execFileSync('find', ['.', '-type', 'f'], { cwd: out }).toString().trim().split('\n').map((path) => path.slice(2)).sort()
  return { files, read: (path) => execFileSync('cat', [join(out, path)]) }
}

it('gives an export with all that a site needs', async () => {
  const { files, read } = await unzip('astro')
  expect(files).toEqual(expect.arrayContaining(['public/año nuevo.png', 'src/design/home/home.astro', 'src/design/home/home.code.ts', 'src/design/web.ts', 'src/pages/[...path].astro']))
  expect(files).not.toContain('public/unused.png')
  expect(read('public/año nuevo.png').equals(IMAGE)).toBe(true)
  expect(read('src/design/home/home.code.ts').toString()).toContain('Mine')
})

it('has the fonts of the design, with their files', async () => {
  const font = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0, 255])
  await put('site/public/fonts/a b.woff2', font)
  await put('site/public/fonts/unused.woff2', font)
  await put('site/design/onesight.json', '{ "public": "../public", "export": { "vue": {} }, "fonts": { "Brand": [{ "src": "/fonts/a b.woff2" }] } }')
  const { files, read } = await unzip('vue')
  expect(files.filter((path) => path.includes('font'))).toEqual(['public/fonts/a b.woff2', 'src/design/fonts.css'])
  expect(read('public/fonts/a b.woff2').equals(font)).toBe(true)
  expect(read('src/design/fonts.css').toString()).toContain('src: url("/fonts/a%20b.woff2")')
})

it('does not need a directory, and says what is wrong', async () => {
  expect((await unzip('vue')).files).toContain('src/design/home/home.vue')
  expect((await download('cobol')).status).toBe(400)
  await put('site/design/home/home.html', '<template view="home"><p>{nothing}</p></template>\n')
  expect(await (await download('vue')).json()).toMatchObject({ error: expect.stringContaining('The design has errors') })
})
