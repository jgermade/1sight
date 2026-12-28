/* Where a design goes in GitHub, as the server says it. Only a server with accounts has it. */

import { ask } from './api'
import { Cell } from './derive'
import type { Target } from './exports'

export interface Pull { readonly url: string; readonly number: number }
/** What there is to choose in a repository, and where the code would go. */
export interface RepositoryInside {
  readonly branch: string
  readonly branches: readonly string[]
  readonly directories: readonly string[]
  readonly offered: { readonly to: string; readonly pages: string; readonly public: string }
}
/** Its directories are from the root of the repository. */
export interface GitHubPlace {
  /** The connection of the server, or a token of the project from before. */
  readonly with: 'app' | 'token'
  readonly repository: string
  readonly branch: string
  readonly target: Target
  readonly to: string
  readonly pages: string | null
  readonly public: string
  /** Whether an assistant can publish, through MCP. */
  readonly assistants: boolean
  readonly pull: Pull | null
}
export interface GitHubState {
  readonly place: GitHubPlace | null
  /** Whether the server is connected with GitHub. */
  readonly hasApp: boolean
  readonly isOwner: boolean
  readonly isAdmin: boolean
}
export interface Published { readonly pull: Pull | null; readonly written: number; readonly deleted: number; readonly isNew: boolean }

const files = (count: number, what: string): string => `${count} ${count === 1 ? 'file' : 'files'} ${what}`
function describe({ pull, written, deleted, isNew }: Published): string {
  const parts = [...(written > 0 ? [files(written, 'written')] : []), ...(deleted > 0 ? [files(deleted, 'deleted')] : [])]
  if (parts.length === 0) return pull ? 'The pull request has the design as it is now.' : 'The repository has the design as it is now.'
  return `${isNew ? 'There is a new pull request' : 'It is in the pull request that was open'}: ${parts.join(', ')}.`
}

/** What the editor knows of GitHub, for the bar and for Export. */
export class GitHub {
  /** `undefined` where there is none: on a computer the code is already in the repository. */
  readonly state = new Cell<GitHubState | undefined>(undefined)
  readonly isPublishing = new Cell(false)
  /** How the last time went. */
  readonly result = new Cell<{ text: string; pull: Pull | null } | undefined>(undefined)
  readonly problem = new Cell<string | undefined>(undefined)

  async load(): Promise<void> {
    this.state.value = await ask<GitHubState | null>('api/github').catch(() => null) ?? undefined
  }
  async save(place: object): Promise<void> { this.state.value = await ask<GitHubState>('api/github', place) }
  async forget(): Promise<void> {
    this.dismiss()
    this.state.value = await ask<GitHubState>('api/github/forget', {})
  }
  dismiss(): void { this.result.value = this.problem.value = undefined }
  async publish(): Promise<void> {
    if (this.isPublishing.value) return
    this.isPublishing.value = true
    this.dismiss()
    try {
      const published = await ask<Published>('api/github/publish', {})
      this.result.value = { text: describe(published), pull: published.pull }
      await this.load()
    } catch (error) {
      this.problem.value = (error as Error).message
    } finally {
      this.isPublishing.value = false
    }
  }
}
