import { execFileSync } from 'node:child_process'
import { createVerify, generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

interface Pull { number: number; state: 'open' | 'closed'; title: string; body: string; head: { ref: string }; base: { ref: string }; html_url: string }
interface Asked { method: string; path: string; body: any; token: string | undefined }

/** As much of GitHub as 1sight asks for. The repository is one of git, so a hash or a tree that is not right does not pass. */
export class FakeGitHub {
  readonly #server = createServer((request, response) => {
    let text = ''
    request.on('data', (part) => { text += part })
    request.on('end', () => {
      const asked = { method: request.method!, path: request.url!, body: text ? JSON.parse(text) : undefined, token: request.headers.authorization?.replace('Bearer ', '') }
      this.asked.push(asked)
      let answer: [number, unknown]
      try {
        answer = this.#answer(asked)
      } catch (error) {
        answer = [500, { message: (error as Error).message }]
      }
      response.writeHead(answer[0], { 'Content-Type': 'application/json' }).end(JSON.stringify(answer[1]))
    })
  })
  readonly #keys = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } })
  readonly asked: Asked[] = []
  pulls: Pull[] = []
  /** What each token can do. */
  readonly tokens: Record<string, 'write' | 'read'> = { good_token: 'write', weak_token: 'read' }
  /** Who installed the app. All of them have a repository "site", and it is the same one. */
  accounts: { id: number; login: string }[] = [{ id: 70, login: 'acme' }]

  constructor(readonly directory: string) {}

  async open(): Promise<string> {
    await new Promise<void>((done) => { this.#server.listen(0, '127.0.0.1', done) })
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`
  }
  close = (): Promise<void> => new Promise((done) => { this.#server.closeAllConnections(); this.#server.close(() => { done() }) })

  git(args: readonly string[], input?: string | Buffer, env: Record<string, string> = {}): string {
    const who = { GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.com' }
    return execFileSync('git', args, { cwd: this.directory, input, env: { ...process.env, ...who, ...env }, stdio: ['pipe', 'pipe', 'pipe'] }).toString()
  }
  files = (branch: string): string[] => this.git(['ls-tree', '-r', '--name-only', branch]).trim().split('\n')
  read = (branch: string, path: string): string => this.git(['show', `${branch}:${path}`])
  /** Somebody else commits in a branch. */
  commit(branch: string, files: Readonly<Record<string, string | null>>): void {
    const [tree] = [this.#tree(branch, Object.entries(files).map(([path, content]) => ({ path, mode: '100644', ...(content === null ? { sha: null } : { content }) })))]
    this.git(['update-ref', `refs/heads/${branch}`, this.git(['commit-tree', tree, '-p', branch, '-m', 'theirs']).trim()])
  }
  start(): void {
    this.git(['init', '-q', '--bare', '.'])
    const empty = this.git(['mktree'], '').trim()
    this.git(['update-ref', 'refs/heads/main', this.git(['commit-tree', empty, '-m', 'first']).trim()])
  }

  #tree(base: string, entries: readonly { path: string; mode: string; content?: string; sha?: string | null }[]): string {
    const env = { GIT_INDEX_FILE: `${this.directory}/index-${Math.random()}` }
    this.git(['read-tree', base], undefined, env)
    for (const { path, mode, content, sha } of entries) {
      if (sha === null) this.git(['update-index', '--index-info'], `0 ${'0'.repeat(40)}\t${path}\n`, env)
      else this.git(['update-index', '--add', '--cacheinfo', `${mode},${sha ?? this.#blob(Buffer.from(content!))},${path}`], undefined, env)
    }
    return this.git(['write-tree'], undefined, env).trim()
  }
  #blob = (content: Buffer): string => this.git(['hash-object', '-w', '--stdin'], content).trim()
  #hash(name: string): string | undefined {
    try { return this.git(['rev-parse', '-q', '--verify', name]).trim() } catch { return undefined }
  }
  #isApp(token: string | undefined): boolean {
    const [head, claims, signature] = (token ?? '').split('.')
    if (!signature) return false
    const { iss, iat, exp } = JSON.parse(Buffer.from(claims!, 'base64url').toString())
    return iss === '7' && exp - iat <= 600 && createVerify('RSA-SHA256').update(`${head}.${claims}`).verify(this.#keys.publicKey, signature, 'base64url')
  }

  #answer({ method, path, body, token }: Asked): [number, unknown] {
    const at = new URL(path, 'http://a').pathname
    if (method === 'POST' && at === '/app-manifests/one-code/conversions') return [201, { id: 7, name: '1sight test', html_url: 'https://github.com/apps/1sight-test', pem: this.#keys.privateKey }]
    if (this.#isApp(token)) {
      const installation = (account: { id: number; login: string }) => ({ id: account.id * 10, account, html_url: `https://github.com/settings/installations/${account.id * 10}`, suspended_at: null })
      if (at === '/app') return [200, { id: 7, owner: { id: 70, login: 'acme' } }]
      if (at === '/app/installations') return [200, this.accounts.map(installation)]
      const [, login] = /^\/repos\/([\w-]+)\/site\/installation$/.exec(at) ?? []
      const found = this.accounts.find((account) => account.login === login)
      if (found) return [200, installation(found)]
      const [, id] = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(at) ?? []
      const owner = this.accounts.find((account) => String(account.id * 10) === id)
      if (method === 'POST' && owner) {
        this.tokens[`app_token_${owner.login}`] = 'write'
        return [201, { token: `app_token_${owner.login}` }]
      }
      return [404, { message: 'Not Found' }]
    }
    const can = this.tokens[token ?? '']
    if (!can) return [401, { message: 'Bad credentials' }]
    const own = token!.startsWith('app_token_') ? token!.slice('app_token_'.length) : 'acme'
    if (at === '/installation/repositories') return [200, { repositories: [{ full_name: `${own}/site` }] }]
    if (!at.startsWith(`/repos/${own}/site`)) return [404, { message: 'Not Found' }]
    const rest = at.slice(`/repos/${own}/site`.length)
    if (rest === '') return [200, { default_branch: 'main', permissions: { push: can === 'write' } }]
    if (method !== 'GET' && can !== 'write') return [403, { message: 'Resource not accessible by personal access token' }]
    const [, name] = /^\/git\/refs?\/heads\/(.+)$/.exec(rest) ?? []
    if (method === 'GET') {
      const last = rest.split('/').at(-1)!
      if (name) {
        const sha = this.#hash(`refs/heads/${name}`)
        return sha ? [200, { object: { sha } }] : [404, { message: 'Not Found' }]
      }
      if (rest === '/branches') return [200, this.git(['for-each-ref', '--format=%(refname:short)', 'refs/heads']).trim().split('\n').map((name) => ({ name }))]
      if (rest.startsWith('/git/commits/')) return [200, { tree: { sha: this.#hash(`${last}^{tree}`) } }]
      if (rest.startsWith('/git/trees/')) {
        const all = this.git(['ls-tree', '-r', '-t', last]).trim().split('\n').filter(Boolean).map((line) => /^\d+ (\w+) (\w+)\t(.+)$/.exec(line)!)
        return [200, { truncated: false, tree: all.map(([, type, sha, path]) => ({ type, sha, path })) }]
      }
      if (rest.startsWith('/git/blobs/')) return [200, { encoding: 'base64', content: this.git(['cat-file', 'blob', last]) && Buffer.from(this.git(['cat-file', 'blob', last])).toString('base64').replace(/.{60}/g, '$&\n') }]
      if (rest.startsWith('/pulls/')) {
        const pull = this.pulls.find(({ number }) => number === Number(last))
        return pull ? [200, pull] : [404, { message: 'Not Found' }]
      }
    }
    if (method === 'POST') {
      if (rest === '/git/blobs') return [201, { sha: this.#blob(Buffer.from(body.content, body.encoding)) }]
      if (rest === '/git/trees') return [201, { sha: this.#tree(body.base_tree, body.tree) }]
      if (rest === '/git/commits') return [201, { sha: this.git(['commit-tree', body.tree, ...body.parents.flatMap((one: string) => ['-p', one]), '-m', body.message]).trim() }]
      if (rest === '/git/refs') {
        if (this.#hash(body.ref)) return [422, { message: 'Reference already exists' }]
        this.git(['update-ref', body.ref, body.sha])
        return [201, {}]
      }
      if (rest === '/pulls') {
        const number = this.pulls.length + 1
        const pull: Pull = { number, state: 'open', title: body.title, body: body.body, head: { ref: body.head }, base: { ref: body.base }, html_url: `https://github.com/acme/site/pull/${number}` }
        this.pulls.push(pull)
        return [201, pull]
      }
    }
    if (method === 'PATCH' && name) {
      if (body.force !== false) return [422, { message: 'It would write over others' }]
      this.git(['merge-base', '--is-ancestor', name, body.sha])
      this.git(['update-ref', `refs/heads/${name}`, body.sha])
      return [200, {}]
    }
    return [404, { message: `The tests do not know ${method} ${rest}` }]
  }
}
