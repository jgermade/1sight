import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, expect, it } from 'vitest'
import { FakeGitHub } from '../server/github.js'
import { freePort, MailBox } from '../server/mail.js'
import type { RunningServer } from '../server/rust.js'
import { startServer } from '../server/rust.js'
import { allow, directory, editorDirectory, page } from './harness.js'

let own: RunningServer & { readonly code: string | null }
const box = new MailBox()
const repository = await mkdtemp(join(tmpdir(), 'onesight-repository-'))
const github = new FakeGitHub(repository)
github.start()
// The program that the tests call starts after this.
process.env['ONESIGHT_GITHUB_API'] = await github.open()

beforeEach(async () => {
  await box.open()
  const web = join(directory, 'all/acme/apps/web')
  await mkdir(join(web, 'my-hero'), { recursive: true })
  await writeFile(join(directory, 'all/acme/onesight.project.json'), '{ "name": "acme" }')
  await writeFile(join(web, 'onesight.json'), '{ "name": "Web" }')
  await writeFile(join(web, 'my-hero/my-hero.html'), '<template component="my-hero"><h1>Hello</h1></template>\n')
  await writeFile(join(web, 'my-hero/my-hero.fixtures.json'), '{ "default": { "props": {} } }')
  own = await startServer(join(directory, 'all'), await freePort(), editorDirectory)
})
afterEach(async () => {
  await page.goto('about:blank')
  await own.close()
  await box.close()
})
afterAll(async () => {
  await github.close()
  await rm(repository, { recursive: true })
})

it('makes the app of GitHub, and takes a design there', async () => {
  const ask = (path: string, body: unknown) => page.request.post(own.url + path, { data: body })
  await ask('api/account/setup', { token: own.code, email: 'ana@example.com', mail: { host: '127.0.0.1', port: box.port, from: 'onesight@example.com', tls: 'none' } })
  await ask('api/account/setup/code', { token: own.code, code: await box.code('ana@example.com') })

  // GitHub, which shows the app, makes it, and sends the person back.
  let manifest: Record<string, any> = {}
  await page.route('https://github.com/**', async (route) => {
    const request = route.request()
    manifest = JSON.parse(new URLSearchParams(request.postData()!).get('manifest')!)
    const back = `${manifest['redirect_url']}?code=one-code&state=${new URL(request.url()).searchParams.get('state')}`
    return route.fulfill({ contentType: 'text/html', body: `<a href="${back}">Create the app</a>` })
  })
  // A redirection would go to the real one.
  let next = ''
  await page.route('**/api/accounts/github/made?*', async (route) => {
    const answer = await route.fetch({ maxRedirects: 0 })
    next = answer.headers()['location'] ?? ''
    return route.fulfill({ contentType: 'text/html', body: `<a href="${next}">Go on</a>` })
  })
  await page.goto(own.url)
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'GitHub' }).click()
  await page.getByLabel('Organization').fill('acme')
  await page.getByRole('button', { name: 'Connect GitHub' }).click()
  // The browser writes that it is asked to confirm.
  allow(/403/)
  await page.getByRole('button', { name: 'Send me a code' }).click()
  await page.getByRole('form', { name: 'Confirm with a code' }).getByLabel('Code').fill(await box.confirmation('ana@example.com'))
  await page.keyboard.press('Enter')
  await page.getByRole('link', { name: 'Create the app' }).click()
  await page.getByRole('link', { name: 'Go on' }).waitFor()
  expect(next).toBe('https://github.com/apps/1sight-test/installations/new')
  expect(manifest).toMatchObject({ public: true, default_permissions: { contents: 'write', pull_requests: 'write' } })
  // An administrator lets in another account, which comes back from GitHub.
  github.accounts.push({ id: 90, login: 'other' })
  await page.goto(`${own.url}?installation_id=900&setup_action=install`)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('link', { name: '1sight test' }).waitFor()
  expect(new URL(page.url()).search).toBe('')
  await dialog.getByRole('button', { name: 'Add other' }).click()
  await page.getByRole('button', { name: 'Send me a code' }).click()
  await page.getByRole('form', { name: 'Confirm with a code' }).getByLabel('Code').fill(await box.confirmation('ana@example.com'))
  await page.keyboard.press('Enter')
  const account = dialog.getByRole('listitem').filter({ hasText: 'other' })
  await account.getByRole('button', { name: 'Stop using other' }).waitFor()
  await account.getByLabel('acme').click()
  const projects = async () => (await (await page.request.get(`${own.url}api/accounts/github/given`)).json()).accounts[1].projects
  await expect.poll(projects).toEqual(['acme'])

  await page.goto(`${own.url}acme/apps/web/-/`)
  await page.getByRole('button', { name: 'Export', exact: true }).click()
  await page.getByRole('button', { name: 'React', exact: true }).click()
  const card = page.getByRole('region', { name: 'GitHub' })
  await card.getByRole('button', { name: 'Choose a repository' }).click()
  const choosing = page.getByRole('form', { name: 'Where it goes in GitHub' })
  await expect.poll(() => choosing.getByRole('combobox', { name: /^Repository/ }).inputValue()).toBe('acme/site')
  await choosing.getByRole('combobox', { name: /^Account/ }).selectOption('other')
  await expect.poll(() => choosing.getByRole('combobox', { name: /^Repository/ }).inputValue()).toBe('other/site')
  await choosing.getByRole('combobox', { name: /^Account/ }).selectOption('acme')
  await expect.poll(() => choosing.getByRole('combobox', { name: /^Repository/ }).inputValue()).toBe('acme/site')
  await expect.poll(() => choosing.getByLabel('Code in').inputValue()).toBe('src/design')
  await choosing.getByRole('button', { name: 'Save' }).click()

  await card.getByRole('button', { name: 'Publish' }).click()
  await page.getByText('There is a new pull request').waitFor()
  expect(await card.getByRole('link', { name: 'Open the pull request 1' }).getAttribute('href')).toBe('https://github.com/acme/site/pull/1')
  expect(github.files('1sight/acme-web')).toContain('src/design/my-hero/my-hero.tsx')

  // An assistant can do it only from here on.
  const place = async () => (await (await page.request.get(`${own.url}acme/apps/web/-/api/github`)).json()).place
  expect(await place()).toMatchObject({ assistants: false })
  await card.getByLabel('Assistants can publish').click()
  await expect.poll(place).toMatchObject({ assistants: true })

  // It changes in the same place, and the rest stays.
  github.git(['update-ref', 'refs/heads/next', 'main'])
  await card.getByRole('button', { name: 'Change' }).click()
  await choosing.getByLabel('Code in').fill('src/ui')
  await choosing.getByRole('combobox', { name: /^Branch/ }).selectOption('next')
  await choosing.getByRole('button', { name: 'Save' }).click()
  await expect.poll(place).toMatchObject({ to: 'src/ui', branch: 'next', assistants: true, pull: { number: 1 } })

  // From any other mode, it is in the bar.
  await page.getByRole('button', { name: 'Components', exact: true }).click()
  await page.getByRole('button', { name: 'Publish' }).click()
  // For another branch, it is another one.
  await expect.poll(async () => (await place()).pull.number).toBe(2)
  await page.getByRole('button', { name: 'Export', exact: true }).click()
  await card.getByRole('button', { name: 'Change' }).click()
  await card.getByRole('button', { name: 'Disconnect' }).click()
  await card.getByRole('button', { name: 'Disconnect acme/site' }).click()
  await card.getByRole('button', { name: 'Choose a repository' }).waitFor()
  expect(await place()).toBe(null)
})
