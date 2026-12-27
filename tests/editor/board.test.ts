import { expect, it } from 'vitest'
import { open, page, preview } from './harness.js'

it('shows every component on the canvas, and opens the one that is clicked', async () => {
  await open('app-button')
  const board = page.getByRole('group', { name: 'All the components' })
  expect(await board.count()).toBe(0)
  await page.getByLabel('Trail').getByRole('button', { name: 'All', exact: true }).click()
  await board.waitFor()
  expect(page.url()).toMatch(/#%2Fcomponents$/)
  await expect.poll(() => board.getByRole('listitem').count()).toBeGreaterThan(1)
  const one = board.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'app-button', exact: true }) })
  const button = one.frameLocator('iframe').locator('button')
  await expect.poll(() => button.count()).toBe(1)

  // They have their own size, at the zoom of the canvas, and nothing is cut.
  const sizes = () => one.locator('.thumb').evaluate((box) => {
    const it = box.querySelector('iframe')!.contentDocument!.querySelector('button')!.getBoundingClientRect()
    return [box.getBoundingClientRect().width, it.width].map(Math.round)
  })
  const zoom = page.getByRole('group', { name: 'Zoom' })
  await zoom.getByTitle('Real size').click()
  await expect.poll(async () => { const [box, it] = await sizes(); return box! - it! }).toBe(0)
  await zoom.getByRole('button', { name: 'Zoom out' }).click()
  await expect.poll(async () => { const [box, it] = await sizes(); return Math.abs(box! - it! * 0.8) }).toBeLessThan(2)

  // It is still there after another visit, and from the mode.
  await page.reload()
  await board.waitFor()
  await one.getByRole('button').click()
  await preview('button').waitFor()
  expect(await page.getByRole('heading', { level: 1 }).textContent()).toBe('app-button')
  await page.getByRole('group', { name: 'Mode' }).getByRole('button', { name: 'Components' }).click()
  await board.waitFor()
})
