import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeEach, expect, it } from 'vitest'
import { directory, file, open, page, preview, row, settled } from './harness.js'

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

  await settled()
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

/** `props` are texts, with their values. */
const component = async (name: string, props: Record<string, string>, markup: string): Promise<void> => {
  await mkdir(join(directory, name))
  const signature = Object.keys(props).map((prop) => `${prop}: string`).join('; ')
  await writeFile(join(directory, name, `${name}.html`), `<template component="${name}" props="${signature}">${markup}</template>\n`)
  await writeFile(join(directory, name, `${name}.css`), '')
  await writeFile(join(directory, name, `${name}.fixtures.json`), JSON.stringify({ default: { props: Object.fromEntries(Object.entries(props).map(([prop, value]) => [prop.replace('?', ''), value])) } }))
}

it('offers the components that take the data', async () => {
  await component('team-head', { title: 'One', intro: 'Two', titleId: 'three' }, '<header><h2 id="{titleId}">{title}</h2><p>{intro}</p></header>')
  await component('person-card', { name: 'Someone', 'photo?': 'data:image/svg+xml,' }, '<article><h3>{name}</h3><template if="photo"><img src="{photo}" alt=""></template></article>')
  await component('person-line', { name: 'Someone', 'photo?': 'data:image/svg+xml,' }, '<li>{name}<template if="photo"><img src="{photo}" alt=""></template></li>')
  await component('phone-line', { title: 'One', phone: 'Two' }, '<p>{title} {phone}</p>')
  await component('more-link', { label: 'One', href: '#one' }, '<a href="{href}">{label}</a>')
  await start()
  await page.keyboard.press('a')
  const find = async (text: string): Promise<void> => panel().getByLabel('Find what to add').fill(text)
  await find('team')
  const head = panel().getByRole('button', { name: 'team as team-head' })
  // What would not be seen is said before.
  await expect.poll(() => head.innerText()).toContain('Without people, more')
  await head.locator('.thumb.shown').waitFor()
  // It lacks something that it needs.
  expect(await panel().getByRole('button', { name: 'as phone-line' }).count()).toBe(0)
  await head.click()
  await expect.poll(html).toContain('<team-head title="{team.title}" intro="{team.intro}" titleId="team-card-team"></team-head>')

  await find('people')
  await panel().getByRole('button', { name: 'people as person-card' }).first().click()
  await expect.poll(async () => (await html()).replace(/>\s+</g, '><')).toMatch(/<ul><template each="person of [\w.]+" key="person.name"><li><person-card name="\{person.name\}" photo="\{person.photo\}"><\/person-card><\/li><\/template><\/ul>/)
  await expect.poll(() => preview('h3').allInnerTexts()).toEqual(['Ada', 'Alan'])

  await find('more')
  await panel().getByRole('button', { name: 'more as more-link' }).first().click()
  await expect.poll(html).toContain('<more-link label="{')
  // One that is already an item goes alone.
  await find('people')
  await panel().getByRole('button', { name: 'people as person-line' }).first().click()
  await expect.poll(async () => (await html()).replace(/>\s+</g, '><')).toContain('key="person.name"><person-line name="{person.name}"')
  // It already shows something like it, so it goes first.
  await find('more')
  await expect.poll(() => panel().locator('.found button').filter({ hasNotText: 'team-head' }).allInnerTexts()).toContain('team.more as more-link')
  const names = (await panel().locator('.found button').allInnerTexts()).map((text) => text.split('\n')[0])
  expect(names[names.indexOf('team.more as more-link') + 1]).toMatch(/more$/)
}, 30_000)

it('draws a part of the texts with the components that take what is inside', async () => {
  await component('more-link', { label: 'One', href: '#one' }, '<a class="more" href="{href}">{label}</a>')
  await component('person-card', { name: 'Someone', 'photo?': 'data:image/svg+xml,' }, '<article><h4>{name}</h4><template if="photo"><img src="{photo}" alt=""></template></article>')
  await start()
  await page.keyboard.press('a')
  const find = async (text: string): Promise<void> => panel().getByLabel('Find what to add').fill(text)
  const labels = async (): Promise<string[]> => (await panel().locator('.found button').allInnerTexts()).map((text) => text.split('\n')[0]!)
  await find('team')
  const built = panel().getByRole('button', { name: /^team with/ })
  // The card would lose the links of each person, and nothing uses it yet.
  await expect.poll(() => built.innerText()).toMatch(/^team with more-link\n+each of links as more-link, more as more-link$/)
  await built.locator('.thumb.shown').waitFor()
  // It is a choice, after the one with elements.
  expect((await labels()).slice(0, 2)).toEqual(['team', 'team with more-link'])
  await built.click()
  await expect.poll(html).toContain('<h2>{team.title}</h2>')
  const flat = async (): Promise<string> => (await html()).replace(/>\s+</g, '><')
  expect(await flat()).toContain('<template each="link of person.links" key="link.url"><li><more-link label="{link.label}" href="{link.url}"></more-link></li></template>')
  expect(await flat()).toContain('<more-link label="{team.more.label}" href="{team.more.url}"></more-link>')
  await expect.poll(() => preview('.more').allInnerTexts()).toEqual(['Mail', 'Phone', 'All of us'])
  await expect.poll(() => preview('h3').allInnerTexts()).toEqual(['Ada', 'Alan'])

  // Where the project already uses both like this, that goes first.
  await find('people')
  await panel().getByRole('button', { name: 'people as person-card' }).first().click()
  await expect.poll(html).toContain('<person-card')
  await find('team')
  await expect.poll(async () => (await labels()).slice(0, 2)).toEqual(['team with person-card, more-link', 'team'])
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await html()).match(/<person-card/g)?.length).toBe(2)
  await expect.poll(() => preview('h4').allInnerTexts()).toEqual(['Ada', 'Alan', 'Ada', 'Alan'])
  // What the card does not show goes next to it.
  expect(await flat()).toMatch(/<li><person-card name="\{person\w*\.name\}" photo="\{person\w*\.photo\}"><\/person-card>(?:<p>[^<]*<\/p>)?<ul><template each="link of person\w*\.links"/)
  await expect.poll(() => preview('.more').allInnerTexts()).toEqual(['Mail', 'Phone', 'All of us', 'Mail', 'Phone', 'All of us'])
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
