import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { buildPages } from '../../packages/render/build-page.js'
import { createServer, loadSite, takeStep } from './rust.js'

const page = fileURLToPath(new URL('../../.tmp/fonts-page/', import.meta.url))
const onest = (alphabet: string): string => fileURLToPath(new URL(`../../node_modules/@fontsource-variable/onest/files/onest-${alphabet}-wght-normal.woff2`, import.meta.url))
const latin = { src: '/fonts/latin.woff2', weight: '100 900', style: 'normal', stretch: '62% 125%', display: 'swap', unicodeRange: 'U+0000-00FF, U+0131, U+20A?' }
const cyrillic = { src: '/fonts/cyrillic.woff2', weight: '100 900', stretch: '62% 125%', unicodeRange: 'U+0400-045F' }
const WRITTEN = '{\n    "margin": 8,\n    "styles": ["b.css", "a.css"],\n    "public": "public"\n}\n'
let root: string
let design: string
let client: Client

beforeAll(() => buildPages(page))
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'onesight-fonts-'))
  design = join(root, 'design')
  await mkdir(join(design, 'public/fonts'), { recursive: true })
  await mkdir(join(design, 'a-title'))
  for (const alphabet of ['latin', 'cyrillic']) await copyFile(onest(alphabet), join(design, `public/fonts/${alphabet}.woff2`))
  await writeFile(join(root, 'package.json'), '{}')
  await writeFile(join(design, 'onesight.json'), WRITTEN)
  await writeFile(join(design, 'b.css'), '@font-face { font-family: "Old One"; src: url(/fonts/old.woff2) }\n')
  await writeFile(join(design, 'a.css'), ':root { --a: 1px }\n')
  await writeFile(join(design, 'a-title/a-title.html'), '<template component="a-title"><p>Wide Мир</p></template>\n')
  await writeFile(join(design, 'a-title/a-title.css'), 'p { font: 40px "Brand Sans", monospace; width: max-content }\n')
  await writeFile(join(design, 'a-title/a-title.fixtures.json'), '{ "default": { "props": {} } }\n')
  const [near, far] = InMemoryTransport.createLinkedPair()
  client = new Client({ name: 'test', version: '0.0.0' })
  await Promise.all([createServer(design, { scripts: page }).connect(far), client.connect(near)])
})
afterEach(async () => {
  await client.close()
  await rm(root, { recursive: true })
})

async function call(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; failed: boolean; image: string | undefined }> {
  const { content, isError } = await client.callTool({ name, arguments: args }) as { content: { text?: string; data?: string }[]; isError?: boolean }
  return { text: content.map(({ text }) => text).join('\n'), failed: isError === true, image: content.find(({ data }) => data)?.data }
}
const file = (): Promise<string> => readFile(join(design, 'onesight.json'), 'utf8')
const written = async (): Promise<any> => JSON.parse(await file())

it('declares a family with a file for each alphabet, changes it and takes it away', async () => {
  const before = await call('read_site')
  expect(before.text).toContain('--- fonts in onesight.json ---\nnone')
  expect(before.text).toContain('which the user changes there ---\nOld One')
  expect(before.text).toContain('that nothing declares ---\n/fonts/cyrillic.woff2\n/fonts/latin.woff2')

  const saved = await call('set_font', { family: 'Brand Sans', files: [latin, cyrillic] })
  expect(saved.text).toContain('Saved: onesight.json')
  expect(saved.text).not.toContain('nothing declares')
  expect(await written()).toEqual({ margin: 8, styles: ['b.css', 'a.css'], public: 'public', fonts: { 'Brand Sans': [latin, cyrillic] } })
  // The rest of the file is as it was written.
  expect((await file()).startsWith(WRITTEN.slice(0, WRITTEN.lastIndexOf('\n}')))).toBe(true)
  const { styles, problems } = await loadSite(design)
  expect(problems).toEqual([])
  expect(styles).toContain('--a: 1px')
  expect(styles.endsWith(`
@font-face { font-family: "Brand Sans"; src: url("/fonts/latin.woff2"); font-weight: 100 900; font-style: normal; font-stretch: 62% 125%; font-display: swap; unicode-range: U+0000-00FF, U+0131, U+20A?; }
@font-face { font-family: "Brand Sans"; src: url("/fonts/cyrillic.woff2"); font-weight: 100 900; font-stretch: 62% 125%; unicode-range: U+0400-045F; }`)).toBe(true)

  expect((await call('set_font', { family: 'Brand Sans', files: [latin, cyrillic] })).text).toContain('It was already so.')
  expect((await call('set_font', { family: 'brand sans', files: [latin] })).text).toContain('It is declared as "Brand Sans".')
  await call('set_font', { family: 'Other', files: [{ src: '/fonts/latin.woff2', weight: 400 }] })
  await call('set_font', { family: 'Brand Sans', files: [{ src: '/fonts/latin.woff2', style: 'Oblique 0deg 10deg', stretch: 'condensed' }] })
  // The order stays.
  expect(Object.entries((await written()).fonts)).toEqual([
    ['Brand Sans', [{ src: '/fonts/latin.woff2', style: 'oblique 0deg 10deg', stretch: 'condensed' }]],
    ['Other', [{ src: '/fonts/latin.woff2', weight: '400' }]],
  ])
  expect((await call('set_font', { family: 'Other', files: null })).failed).toBe(false)
  expect((await call('set_font', { family: 'Other', files: null })).text).toContain('"Other" is not declared')
  await call('set_font', { family: 'Brand Sans', files: null })
  expect(await file()).toBe(WRITTEN)
  expect(await readFile(join(design, 'public/fonts/latin.woff2'))).toEqual(await readFile(onest('latin')))
})

it.each([
  ['another site', { src: 'https://example.com/a.woff2' }, 'not of another one'],
  ['another site without its scheme', { src: '//example.com/a.woff2' }, 'not of another one'],
  ['data', { src: 'data:font/woff2;base64,d09GMg.woff2' }, 'not of another one'],
  ['a path out of the site', { src: '/../secret.woff2' }, 'not of another one'],
  ['a path out of the site that is hidden', { src: '/%2e%2e/secret.woff2' }, 'not of another one'],
  ['a file that is not there', { src: '/fonts/none.woff2' }, 'The site has no "/fonts/none.woff2".'],
  ['a file that is not a font', { src: '/fonts/fake.woff2' }, 'is not a font'],
  ['a style sheet', { src: '/fonts/a.css' }, 'not of another one'],
  ['CSS in the address', { src: '/fonts/latin.woff2"); } * { color: red } a { b: url("x.woff2' }, 'not of another one'],
  ['CSS in the weight', { weight: '400; } * { color: red }' }, '"weight" is'],
  ['a weight that is too high', { weight: '100 1001' }, '"weight" is'],
  ['a range from the highest', { weight: '900 100' }, '"weight" is'],
  ['CSS in the style', { style: 'italic; color: red' }, '"style" is'],
  ['a style with too many angles', { style: 'oblique 0deg 1deg 2deg' }, '"style" is'],
  ['CSS in the width', { stretch: '75%; color: red' }, '"stretch" is'],
  ['a width without its unit', { stretch: '75' }, '"stretch" is'],
  ['CSS in display', { display: 'swap }' }, '"display" is'],
  ['CSS in the characters', { unicodeRange: 'U+0-FF; } a { color: red' }, '"unicodeRange" is'],
  ['characters that do not exist', { unicodeRange: 'U+0-110000' }, '"unicodeRange" is'],
  ['a range of characters from the last', { unicodeRange: 'U+FF-00' }, '"unicodeRange" is'],
  ['another field', { ascentOverride: '90%' }, 'Unrecognized key: "ascentOverride"'],
])('refuses %s', async (_, wrong, message) => {
  await writeFile(join(design, 'public/fonts/fake.woff2'), 'body { color: red }')
  await writeFile(join(design, 'secret.woff2'), 'wOF2')
  const { text, failed } = await call('set_font', { family: 'Brand Sans', files: [{ src: '/fonts/latin.woff2', ...wrong }] })
  expect(failed).toBe(true)
  expect(text).toContain(message)
  expect(await file()).toBe(WRITTEN)
})

it('refuses names that are not of a family, and calls without files', async () => {
  for (const family of ['', 'A"; } * { color: red }', 'A\\', 'A\nB', '</style>', 'a'.repeat(101)]) {
    expect((await call('set_font', { family, files: [latin] })).text).toContain('The name of a family has')
  }
  expect((await call('set_font', { family: 'A', files: [] })).text).toContain('between 1 and 200 files')
  expect((await call('set_font', { family: 'A' })).text).toContain('missing field `files`')
  await writeFile(join(design, 'onesight.json'), '{}')
  expect((await call('set_font', { family: 'A', files: [latin] })).text).toContain('does not say which directory is "public"')
})

it('says what is wrong in what a person writes, and shows the rest', async () => {
  await writeFile(join(design, 'onesight.json'), JSON.stringify({ public: 'public', fonts: { A: [{ src: '/fonts/latin.woff2' }, { src: '/fonts/gone.woff2' }] } }))
  const { styles, problems } = await loadSite(design)
  expect(problems).toEqual(['onesight.json fonts A: The site has no "/fonts/gone.woff2".'])
  expect(styles).toBe('\n@font-face { font-family: "A"; src: url("/fonts/latin.woff2"); }')
  await writeFile(join(design, 'onesight.json'), '{ "fonts": { "A": [{ "src": "/a.woff2", "weight": "x" }] } }')
  const wrong = await loadSite(design)
  expect(wrong.styles).toBe('')
  expect(wrong.problems[0]).toContain('onesight.json fonts A: File 1: "weight" is')
})

it('changes the margin between 0 and 200', async () => {
  for (const margin of [0, 200]) {
    expect((await call('set_margin', { margin })).text).toContain(`--- margin in onesight.json ---\n${margin}`)
    expect(await file()).toBe(WRITTEN.replace('8', String(margin)))
  }
  for (const margin of [201, -1, 1.5]) {
    const { text, failed } = await call('set_margin', { margin })
    expect([text, failed]).toEqual([expect.stringContaining('between 0 and 200'), true])
  }
  expect((await call('set_margin', { margin: '8' })).text).toContain('expected number')
  expect((await call('set_margin')).text).toContain('missing field `margin`')
  expect((await written()).margin).toBe(200)
  expect((await call('set_margin', { margin: null })).text).toContain('none: some space')
  expect(await written()).toEqual({ styles: ['b.css', 'a.css'], public: 'public' })
})

it('goes back, step by step', async () => {
  await call('set_font', { family: 'Brand Sans', files: [latin] })
  await call('set_margin', { margin: 0 })
  expect(await takeStep(design, 'undo')).toMatchObject({ ok: true })
  expect(await written()).toMatchObject({ margin: 8, fonts: { 'Brand Sans': [latin] } })
  await takeStep(design, 'undo')
  expect(await file()).toBe(WRITTEN)
  await takeStep(design, 'redo')
  expect((await written()).fonts).toEqual({ 'Brand Sans': [latin] })
})

it('is seen in the next screenshot, each alphabet with its file', async () => {
  const shoot = async (): Promise<string> => {
    const { text, image } = await call('screenshot', { component: 'a-title' })
    expect(text).not.toContain('Not loaded')
    return image!
  }
  await writeFile(join(design, 'b.css'), '')
  const plain = await shoot()
  await call('set_font', { family: 'Brand Sans', files: [latin] })
  const one = await shoot()
  await call('set_font', { family: 'Brand Sans', files: [latin, cyrillic] })
  const both = await shoot()
  await call('set_margin', { margin: 0 })
  const alone = await shoot()
  expect(new Set([plain, one, both, alone]).size).toBe(4)
  expect(Buffer.from(alone, 'base64').readUInt32BE(20)).toBe(Buffer.from(both, 'base64').readUInt32BE(20) - 8)
})
