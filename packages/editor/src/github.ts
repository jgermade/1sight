/* Where a design goes in GitHub, as the server says it. Only a server with accounts has it. */

import type { ExportSettings, Shape, Target } from './exports'

export interface Pull { readonly url: string; readonly number: number }
export interface GitHubPlace {
  readonly with: 'app' | 'token'
  readonly repository: string
  readonly branch: string
  readonly target: Target
  /** As in `onesight.json`, from the root of the repository. */
  readonly settings: unknown
  readonly public: string
  readonly pull: Pull | null
}
export interface GitHubState {
  readonly place: GitHubPlace | null
  /** Whether an administrator made an app of GitHub for the server. */
  readonly hasApp: boolean
  readonly hasToken: boolean
  readonly isOwner: boolean
  readonly isAdmin: boolean
}
export interface Published { readonly pull: Pull | null; readonly written: number; readonly deleted: number; readonly isNew: boolean }

export async function readGitHub(): Promise<GitHubState | undefined> {
  const response = await fetch('api/github').catch(() => undefined)
  return response?.ok ? await response.json() as GitHubState | null ?? undefined : undefined
}

/** The settings with everything, from the ones that say only what is not the usual. */
export function settingsOf(written: unknown): ExportSettings {
  const given = typeof written === 'string' ? { to: written } : written as Partial<ExportSettings> & { to: string }
  const as: Shape = given.as ?? 'components'
  return { pages: null, prefixFirst: false, endSlash: as === 'web', router: null, render: 'build', ...given, as }
}

/** The page of GitHub that makes a token with what 1sight needs. The person chooses there the repository. */
export const NEW_TOKEN = 'https://github.com/settings/personal-access-tokens/new?name=1sight&description=Pull+requests+with+the+code+of+a+design&contents=write&pull_requests=write'

const files = (count: number, what: string): string => `${count} ${count === 1 ? 'file' : 'files'} ${what}`
export function describe({ pull, written, deleted, isNew }: Published): string {
  const parts = [...(written > 0 ? [files(written, 'written')] : []), ...(deleted > 0 ? [files(deleted, 'deleted')] : [])]
  if (parts.length === 0) return pull ? 'The pull request has the design as it is now.' : 'The repository has the design as it is now.'
  return `${isNew ? 'There is a new pull request' : 'It is in the pull request that was open'}: ${parts.join(', ')}.`
}
