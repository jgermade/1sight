import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeEach, expect, it } from 'vitest'
import { directory, file, open, page, preview, row } from './harness.js'

/* Adding data that is already drawn, next to the selected element. */

const panel = () => page.getByRole('region', { name: 'Add', exact: true })
const html = (): Promise<string> => file('team-card/team-card.html')
beforeEach(() => page.setDefaultTimeout(5000))
const add = async (name: string): Promise<void> => panel().getByRole('button', { name }).first().click()
const start = async (): Promise<void> => {
  await mkdir(join(directory, 'texts/en'), { recursive: true })
  await writeFile(join(directory, 'texts/en/team.yml'), `title: The team
intro: Who we are
people:
  - name: Ada
    photo: /ada.svg
    photoAlt: Ada in a boat
    links:
      - { label: Mail, url: "#mail" }
      - { label: Phone, url: "#phone" }
  - name: Alan
    links: []
more: { label: All of us, url: "#all" }
`)
  await writeFile(join(directory, 'onesight.json'), '{ "content": { "path": "texts/{language}", "languages": ["en"] } }')
  await page.route('**/ada.svg', (route) => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg"/>' }))
  await open('app-button')
  await page.getByRole('button', { name: 'New', exact: true }).click()
  await page.keyboard.type('Team card')
  await page.keyboard.press('Enter')
  await page.getByRole('treeitem', { name: 'article', selected: true }).waitFor()
  await page.locator('.quick-bar').waitFor()
}

it('draws a part of the texts at once, with its lists, links and images', async () => {
  await start()
  await page.locator('.quick-bar').getByRole('button', { name: 'Add', exact: true }).click()
  await page.keyboard.type('team')
  await page.keyboard.press('Enter')
  await expect.poll(html).toContain('<h2>{team.title}</h2>')
  const written = (await html()).replace(/>\s+</g, '><')
  expect(written).toContain('<p>{team.intro}</p>')
  expect(written).toContain('<ul><template each="person of team.people" key="person.name"><li><h3>{person.name}</h3><template if="person.photo"><img src="{person.photo}" alt="{person.photoAlt}"></template><ul>')
  expect(written).toContain('<ul><template each="link of person.links" key="link.url"><li><a href="{link.url}">{link.label}</a></li></template></ul>')
  expect(written).toContain('<div><a href="{team.more.url}">{team.more.label}</a></div>')
  await expect.poll(() => preview('h3').allInnerTexts()).toEqual(['Ada', 'Alan'])
}, 30_000)

it('adds one thing after another, inside or after the selected one', async () => {
  await start()
  await page.keyboard.press('a')
  await add('title The team')
  await expect.poll(html).toContain('<h2>{title}</h2>')
  await add('people 2 items')
  await expect.poll(html).toContain('each="person of people"')
  // After the list, although a list holds things.
  await expect.poll(() => panel().locator('.target').innerText()).toBe('After ul')
  await add('intro Who')
  await expect.poll(() => preview('article').locator('> *').evaluateAll((all) => all.map(({ tagName }) => tagName))).toEqual(['H2', 'UL', 'P'])

  // In an item, what each one has.
  await row('0.1.0.0').click()
  await panel().getByRole('button', { name: 'person.name', exact: false }).first().waitFor()
  await panel().getByLabel('Find what to add').fill('Button text')
  await page.keyboard.press('Enter')
  await expect.poll(html).toContain('<p>{buttonText}</p>')
  // In a line of text, as one more part of it.
  await preview('p').filter({ hasText: 'Button text' }).first().waitFor()
  await panel().getByRole('button', { name: 'Inside it' }).click()
  await panel().getByLabel('Find what to add').fill('More')
  await panel().getByRole('button', { name: 'New text' }).click()
  await expect.poll(html).toContain('<span>{more}</span>')
  await page.keyboard.press('Escape')
  await expect.poll(() => panel().count()).toBe(0)
}, 30_000)

it('drags a list to where it goes', async () => {
  await start()
  await page.keyboard.press('a')
  await add('title The team')
  await preview('h2').waitFor()
  await panel().getByRole('button', { name: 'people 2 items' }).dragTo(row('0'))
  await expect.poll(html).toContain('<h3>{person.name}</h3>')
  // It is still there for the next one.
  await add('intro Who')
  await expect.poll(html).toContain('<p>{intro}</p>')
}, 30_000)

it('takes whole rules of another place', async () => {
  await open('app-button')
  await row('0').click()
  await page.getByRole('button', { name: 'Another rule…' }).click()
  await page.getByLabel('Another rule').fill('.button:hover { color: red } /* { */ .button:hover { opacity: 0.5 } @keyframes in { from { opacity: 0 } } @media (min-width: 900px) { .button { margin: 3px } }')
  await page.getByLabel('Another rule').press('Enter')
  await expect.poll(() => file('app-button/app-button.css')).toContain('margin: 3px')
  expect(await file('app-button/app-button.css')).toMatch(/\.button:hover \{\s*color: red;\s*opacity: 0\.5;\s*\}/)
  expect(await file('app-button/app-button.css')).toMatch(/@keyframes in \{\s*from \{/)
  expect(await file('app-button/app-button.css')).toMatch(/@media \(min-width: 900px\) \{\s*\.button \{\s*margin: 3px/)

  // Nothing is lost without saying so.
  await page.getByRole('button', { name: 'Another rule…' }).click()
  await page.getByLabel('Another rule').fill('.button { color: red } @supports (display: grid) { .button { margin: 9px } }')
  await page.getByLabel('Another rule').press('Enter')
  await page.getByRole('alert').filter({ hasText: '@supports' }).waitFor()
  expect(await file('app-button/app-button.css')).not.toContain('9px')
}, 30_000)
