import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { freePort, MailBox } from '../server/mail.js'
import type { RunningServer } from '../server/rust.js'
import { startServer } from '../server/rust.js'
import { directory, editorDirectory, page } from './harness.js'

let own: RunningServer & { readonly code: string | null }
const box = new MailBox()
// In a cluster, with a chart that does not let it update itself. The program that the tests call starts after this.
Object.assign(process.env, { KUBERNETES_SERVICE_HOST: '127.0.0.1', ONESIGHT_UPDATE_CHECK: 'on', ONESIGHT_RELEASES: 'http://127.0.0.1:9/releases' })
beforeEach(async () => {
  await box.open()
  await mkdir(join(directory, 'all/acme'), { recursive: true })
  await writeFile(join(directory, 'all/acme/onesight.project.json'), '{ "name": "acme" }')
  own = await startServer(join(directory, 'all'), await freePort(), editorDirectory)
})
afterEach(async () => {
  await page.goto('about:blank')
  await own.close()
  await box.close()
})

it('has a menu with the sections, and says how to update from here', async () => {
  const ask = (path: string, body: unknown) => page.request.post(own.url + path, { data: body })
  await ask('api/account/setup', { token: own.code, email: 'ana@example.com', mail: { host: '127.0.0.1', port: box.port, from: 'onesight@example.com', tls: 'none' } })
  await ask('api/account/setup/code', { token: own.code, code: await box.code('ana@example.com') })
  await page.goto(own.url)
  await page.getByRole('button', { name: 'Settings' }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  const menu = dialog.getByRole('navigation', { name: 'Sections' })
  const show = (name: string) => menu.getByRole('button', { name, exact: true }).click()
  expect(await menu.getByRole('button').allTextContents()).toEqual(['Your account', 'Tokens', 'Version', 'Accounts', 'Confirming', 'Mail', 'GitHub'])
  await dialog.getByText('ana@example.com').first().waitFor()
  await show('Version')
  await dialog.getByText('--set selfUpdate.enabled=true').waitFor()
  expect(await dialog.getByText('ana@example.com').first().isVisible()).toBe(false)
  // What is half written stays there while another section is seen.
  await show('Mail')
  await dialog.getByLabel('Mail server').fill('mail.example.com')
  await show('Accounts')
  await dialog.getByLabel('ana@example.com is an administrator').waitFor()
  await show('Mail')
  expect(await dialog.getByLabel('Mail server').inputValue()).toBe('mail.example.com')

  // In a phone, the menu is under the section, and every one can be reached.
  await page.setViewportSize({ width: 390, height: 800 })
  const [body, tabs] = [(await dialog.locator('.settings-body').boundingBox())!, (await menu.boundingBox())!]
  expect(tabs.y).toBeGreaterThanOrEqual(body.y + body.height)
  await show('GitHub')
  await dialog.getByRole('button', { name: 'Connect GitHub' }).waitFor()
})
