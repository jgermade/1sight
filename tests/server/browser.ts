import { expect } from 'vitest'
import type { MailBox } from './mail.js'

export interface Answer { readonly status: number; readonly json: any; readonly text: string; readonly headers: Headers }

/** Somebody with a browser. */
export class Browser {
  cookie = ''
  /** `url` is a function because each test has a server of its own. */
  constructor(readonly email: string, private readonly url: () => string, private readonly box: MailBox) {}
  async ask(path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
    const response = await fetch(this.url() + path, {
      redirect: 'manual', headers: { ...(this.cookie && { Cookie: this.cookie }), ...(body !== undefined && { 'Content-Type': 'application/json' }), ...headers },
      ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }),
    })
    const cookie = response.headers.get('set-cookie')
    if (cookie) this.cookie = cookie.split(';')[0]!
    const text = await response.text()
    return { status: response.status, text, headers: response.headers, json: /^[{[]/.test(text) ? JSON.parse(text) : undefined }
  }
  async status(path: string, body?: unknown, headers?: Record<string, string>): Promise<number> {
    return (await this.ask(path, body, headers)).status
  }
  /** Makes the first administrator. */
  async setUp(code: string | null): Promise<this> {
    const mail = { host: '127.0.0.1', port: this.box.port, from: 'onesight@example.com', tls: 'none' }
    expect(await this.status('api/account/setup', { token: code, email: this.email, mail })).toBe(200)
    expect(await this.status('api/account/setup/code', { token: code, code: await this.box.code(this.email) })).toBe(200)
    return this
  }
  async enter(): Promise<this> {
    expect(await this.status('api/account/code', { email: this.email })).toBe(200)
    expect(await this.status('api/account/enter', { email: this.email, code: await this.box.code(this.email) })).toBe(200)
    return this
  }
  /** What an administrator confirms with a code by mail. */
  async confirming(path: string, body: unknown): Promise<Answer> {
    const { status, json } = await this.ask(path, body)
    expect([status, json.confirm?.ways], path).toEqual([403, ['email']])
    expect(await this.status('api/account/confirm/start', { id: json.confirm.id, by: 'email' })).toBe(200)
    expect(await this.status('api/account/confirm', { id: json.confirm.id, code: await this.box.confirmation(this.email) })).toBe(200)
    return this.ask(path, body)
  }
}
