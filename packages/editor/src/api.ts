/** Whether the session ended. The page is asked again, which goes to the one to enter. */
export function leftOut(response: Response): boolean {
  if (response.status === 401) location.reload()
  return response.status === 401
}

/** What an administrator has to confirm. */
export interface Asked { readonly id: string; readonly what: string; readonly ways: readonly ('passkey' | 'email')[] }

/** Whether they did, in the dialog that is open, or in one of its own. */
async function confirms(asked: Asked): Promise<boolean> {
  const ConfirmDialog = await import('./ConfirmDialog.html')
  const place = document.createElement('div')
  const header = document.querySelector('dialog[open] > header')
  if (header) {
    place.className = 'over-dialog'
    header.after(place)
  } else document.body.append(place)
  const isConfirmed = await new Promise<boolean>((answer) => { ConfirmDialog.default.mount(place, { asked, answer }) })
  place.remove()
  return isConfirmed
}

/** What the server answers, or an error that people can read. With a body, it changes something. If it has to be confirmed, it asks for it and goes on. */
export async function ask<Answer = unknown>(path: string, body?: unknown): Promise<Answer> {
  const response = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .catch(() => { throw new Error('There is no connection with 1sight.') })
  const answer = (await response.json().catch(() => ({ error: 'It could not be done. The onesight process tells why.' }))) as Answer | { error: string; confirm?: Asked }
  if (typeof answer === 'object' && answer !== null && 'error' in answer) {
    if (!answer.confirm) throw new Error(answer.error)
    if (await confirms(answer.confirm)) return ask(path, body)
    throw new Error('It was not confirmed, so nothing changed.')
  }
  return answer as Answer
}

export interface MailServer {
  host: string
  port: number
  from: string
  username: string
  password: string
  tls: 'starttls' | 'tls' | 'none'
}

/** What is in the fields of `MailFields`. */
export function mailIn(form: HTMLFormElement): MailServer {
  const text = (name: string): string => String(new FormData(form).get(name) ?? '').trim()
  return { host: text('host'), port: Number(text('port')), from: text('from'), username: text('username'), password: text('password'), tls: text('tls') as MailServer['tls'] }
}
