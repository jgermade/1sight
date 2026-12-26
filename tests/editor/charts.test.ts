import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { directory, field, file, open, page, preview, selectedNode } from './harness.js'

const chart = () => page.getByRole('region', { name: 'Chart', exact: true })
const insert = (): Promise<void> => page.locator('.insert').getByRole('button', { name: 'Chart', exact: true }).click()
const write = async (props: string, example: object): Promise<void> => {
  await mkdir(join(directory, 'sales-card'))
  await writeFile(join(directory, 'sales-card/sales-card.html'), `<template component="sales-card"${props}>\n  <section class="sales-card"></section>\n</template>\n`)
  await writeFile(join(directory, 'sales-card/sales-card.css'), '')
  await writeFile(join(directory, 'sales-card/sales-card.fixtures.json'), JSON.stringify({ default: { props: example } }))
}
const html = (): Promise<string> => file('sales-card/sales-card.html')

it('draws the data that the component has, and changes how', async () => {
  await writeFile(join(directory, 'types.ts'), `${await file('types.ts')}\nexport interface Sale {\n  id: string\n  amount: number\n  tax: number\n}\n`)
  await write(' props="sales: Sale[]; share: number"', { share: 40, sales: [{ id: 'a', amount: 3, tax: 1 }, { id: 'b', amount: 9, tax: 2 }] })
  await open('sales-card')
  await insert()
  await expect.poll(html).toContain('<chart kind="area" values="{sales}" of="amount"></chart>')
  await expect.poll(() => selectedNode().textContent()).toContain('chart')
  await expect.poll(() => preview('svg path').count()).toBe(2)

  await chart().getByRole('button', { name: 'Bars' }).click()
  await expect.poll(() => preview('svg .bar').count()).toBe(2)
  // One number alone is only for a ring.
  const shows = chart().getByLabel('Shows')
  expect(await shows.locator('option').allTextContents()).toEqual(['sales · amount', 'sales · tax'])
  await shows.selectOption('sales tax')
  await expect.poll(html).toContain('of="tax"')
  await field('From').fill('-2')
  await field('From').press('Enter')
  await expect.poll(html).toContain('min="-2"')

  await chart().getByRole('button', { name: 'Ring' }).click()
  await shows.selectOption('share')
  await field('Of a total of').fill('100')
  await field('Of a total of').press('Enter')
  await chart().getByLabel('Name').fill('Share of the web')
  await chart().getByLabel('Name').press('Enter')
  await expect.poll(html).toContain('<chart kind="ring" values="{share}" max="100" aria-label="Share of the web"></chart>')
  await expect.poll(() => preview('svg .rest').count()).toBe(1)
})

it('takes an example when there is nothing to draw', async () => {
  await write('', {})
  await open('sales-card')
  await insert()
  await expect.poll(html).toContain('props="values: number[]"')
  await expect.poll(html).toContain('values="{values}"')
  await expect.poll(() => preview('svg .line').count()).toBe(1)
})

it('has several series, with their colors, and axes', async () => {
  await writeFile(join(directory, 'types.ts'), `${await file('types.ts')}\nexport interface Sale {\n  id: string\n  month: string\n  web: number\n  store: number\n}\n`)
  await write(' props="sales: Sale[]"', { sales: [{ id: 'a', month: 'Jan', web: 30, store: 12 }, { id: 'b', month: 'Feb', web: 90, store: 40 }] })
  await open('sales-card')
  await insert()
  await chart().getByRole('button', { name: 'Bars' }).click()
  await chart().getByRole('checkbox', { name: 'store' }).check()
  await expect.poll(html).toContain('of="web store"')
  await expect.poll(() => preview('svg .bar').count()).toBe(4)
  await chart().getByRole('checkbox', { name: 'One over the other' }).check()
  await expect.poll(html).toContain(' stacked')

  await field('Color of store').fill('rgb(230, 140, 80)')
  await field('Color of store').press('Enter')
  await expect.poll(() => preview('.bar.store').first().evaluate((bar) => getComputedStyle(bar).fill)).toBe('rgb(230, 140, 80)')

  await expect.poll(() => field('Color of store').inputValue()).toBe('rgb(230, 140, 80)')

  await chart().getByLabel('Texts below').selectOption('month')
  await expect.poll(() => preview('svg .label').allTextContents()).toEqual(['Jan', 'Feb'])
  await chart().getByLabel('Scale').selectOption('3')
  await expect.poll(() => preview('svg .tick').allTextContents()).toEqual(['0', '50', '100', '150'])
  // There is a place for the texts, once.
  expect(await file('sales-card/sales-card.css')).toMatch(/^\.store \{[^}]*\}\s*\.chart \{[^}]*padding: 8px 8px 28px 44px;\s*\}\s*$/)

  // The rules of the series can be chosen, but the one of the chart is first.
  await writeFile(join(directory, 'sales-card/sales-card.css'), `${await file('sales-card/sales-card.css')}.web {\n  color: navy;\n}\n`)
  await expect.poll(() => field('Rule').locator('option').allTextContents()).toEqual(['.store', '.chart', '.web'])
  expect(await field('Rule').inputValue()).toBe('.chart')

  // A ring has one series, and no axes.
  await chart().getByRole('button', { name: 'Ring' }).click()
  await expect.poll(html).toContain('<chart kind="ring" values="{sales}" of="web" class="chart"></chart>')
})
