import type { Server } from 'node:http'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

/** The little of Kubernetes that an update asks for, and the address of GitHub that says which release is the last one. */
export class Cluster {
  readonly name = 'onesight-updater'
  data: Record<string, string> = {}
  jobs: any[] = []
  latest = '999.0.0'
  /** The times that somebody asked for the last release. */
  looks = 0
  /** Refuses the Jobs, as with an account that cannot make them. */
  isClosed = false
  private server: Server | undefined

  async open(): Promise<string> {
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const answer = (status: number, body: unknown, headers = {}) => response.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(body))
        const body = Buffer.concat(chunks).toString()
        const asked = `${request.method} ${request.url}`
        if (asked === 'GET /releases/latest') {
          this.looks++
          return answer(302, {}, { Location: `/releases/tag/v${this.latest}` })
        }
        const map = `/api/v1/namespaces/design/configmaps/${this.name}`
        if (asked === `GET ${map}`) return answer(200, { data: this.data })
        if (asked === `PATCH ${map}` && request.headers['content-type'] === 'application/merge-patch+json') {
          Object.assign(this.data, JSON.parse(body).data)
          return answer(200, {})
        }
        if (asked === 'POST /apis/batch/v1/namespaces/design/jobs') {
          if (this.isClosed) return answer(403, { message: 'jobs.batch is forbidden' })
          this.jobs.push(JSON.parse(body))
          return answer(201, {})
        }
        return answer(404, { message: `Nobody asked for ${asked} before.` })
      })
    })
    await new Promise<void>((done) => this.server!.listen(0, '127.0.0.1', done))
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }
  close(): Promise<void> {
    return new Promise((done) => {
      this.server!.closeAllConnections()
      this.server!.close(() => done())
    })
  }
  clear(): void {
    Object.assign(this, { data: {}, jobs: [], latest: '999.0.0', looks: 0, isClosed: false })
  }
  get said(): { id: string; phase: string; message: string } | undefined {
    return this.data['said'] === undefined ? undefined : JSON.parse(this.data['said'])
  }
}
