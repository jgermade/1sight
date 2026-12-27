import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { Cluster } from '../server/cluster.js'
import { freePort, MailBox } from '../server/mail.js'
import type { RunningServer } from '../server/rust.js'
import { startServer } from '../server/rust.js'
import { allow, directory, editorDirectory, page } from './harness.js'

let own: RunningServer & { readonly code: string | null }
const box = new MailBox()
const cluster = new Cluster()
// The program that the tests call starts after this.
const address = await cluster.open()
Object.assign(process.env, {
  ONESIGHT_KUBERNETES: address, ONESIGHT_UPDATE_NAMESPACE: 'design', ONESIGHT_UPDATE_NAME: cluster.name, ONESIGHT_RELEASES: `${address}/releases`, ONESIGHT_UPDATE_CHECK: 'on',
})
beforeAll(() => { cluster.clear() })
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
afterAll(() => cluster.close())

it('is updated by an administrator who confirms it', async () => {
  const ask = (path: string, body: unknown) => page.request.post(own.url + path, { data: body })
  await ask('api/account/setup', { token: own.code, email: 'ana@example.com', mail: { host: '127.0.0.1', port: box.port, from: 'onesight@example.com', tls: 'none' } })
  await ask('api/account/setup/code', { token: own.code, code: await box.code('ana@example.com') })
  await page.request.get(`${own.url}api/accounts/version?check`)

  await page.goto(own.url)
  await page.getByRole('button', { name: 'Server 999.0.0' }).click()
  const panel = page.getByRole('region', { name: 'Version' })
  await panel.getByText('999.0.0 is out.').waitFor()
  // The browser writes that it is asked to confirm.
  allow(/403/)
  const update = panel.getByRole('button', { name: 'Update to 999.0.0' })
  await update.click()
  const dialog = page.getByRole('dialog', { name: 'Confirm that it is you' })
  await dialog.getByText('Update 1sight to 999.0.0').waitFor()
  // It is inside the other, whose header is still there, and what it covers cannot be used.
  const server = page.getByRole('dialog', { name: 'Server' })
  expect(await server.locator('dialog').count()).toBe(1)
  const isCovered = () => server.getByLabel('Accounts', { exact: true }).evaluate((list) => list.closest('[inert]') !== null)
  expect(await isCovered()).toBe(true)
  // Closing it is to say no, and it leaves the other dialog.
  const refuse = [() => dialog.getByRole('button', { name: 'Close' }).click(), () => page.keyboard.press('Escape'), () => server.locator('.veil').click({ position: { x: 20, y: 200 } })]
  for (const close of refuse) {
    await close()
    await panel.getByText('It was not confirmed, so nothing changed.').waitFor()
    expect([await dialog.count(), await isCovered()]).toEqual([0, false])
    await update.click()
    await dialog.waitFor()
  }
  // The button of the other one closes both.
  await server.getByRole('button', { name: 'Close' }).first().click()
  await server.waitFor({ state: 'detached' })
  expect([await dialog.count(), cluster.data]).toEqual([0, {}])
  await page.getByRole('button', { name: 'Server 999.0.0' }).click()

  await update.click()
  await dialog.getByRole('button', { name: 'Send me a code' }).click()
  await dialog.getByLabel('Code', { exact: true }).fill(await box.confirmation('ana@example.com'))
  await dialog.getByRole('button', { name: 'Confirm' }).click()
  await panel.getByText('999.0.0: Waiting for the updater.').waitFor()
  expect(await update.isDisabled()).toBe(true)

  const { id } = JSON.parse(cluster.data['wanted']!)
  const say = (phase: string, message: string) => { cluster.data['said'] = JSON.stringify({ id, phase, message }) }
  say('running', 'Checking who signed it.')
  await panel.getByText('999.0.0: Checking who signed it.').waitFor()
  say('failed', 'It could not be updated. Nobody signed it.')
  await panel.getByRole('alert').getByText('Nobody signed it.').waitFor()
  // It can be tried again.
  await expect.poll(() => update.isEnabled()).toBe(true)
})
