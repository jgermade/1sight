import type { IconName } from './icons'

export type SettingsSection = 'account' | 'tokens' | 'version' | 'accounts' | 'confirming' | 'mail' | 'github'

interface Described { readonly id: SettingsSection; readonly label: string; readonly icon: IconName; readonly text: string }

/** What everybody has, and what only the administrators of the server do. */
export const SETTINGS: readonly { readonly title: string; readonly isForAdmins: boolean; readonly sections: readonly Described[] }[] = [
  {
    title: 'You', isForAdmins: false, sections: [
      { id: 'account', label: 'Your account', icon: 'person', text: 'How you enter in 1sight.' },
      { id: 'tokens', label: 'Tokens', icon: 'key', text: 'An agent uses the MCP server of the apps of one project with a token, and can do what you can.' },
    ],
  },
  {
    title: 'Server', isForAdmins: true, sections: [
      { id: 'version', label: 'Version', icon: 'server', text: 'The version of 1sight, and how it gets the next one.' },
      { id: 'accounts', label: 'Accounts', icon: 'people', text: 'The owners of a project add its people, and with that they have an account. Administrators create the projects and can enter in all of them.' },
      { id: 'confirming', label: 'Confirming', icon: 'check', text: 'Administrators confirm that it is them to update 1sight, to change who is an administrator, to delete an account, to change the mail or the connection with GitHub, and for their passkeys and new tokens. The others get a mail.' },
      { id: 'mail', label: 'Mail', icon: 'mail', text: 'It sends the codes. When you save it, it sends you a mail to try it.' },
      { id: 'github', label: 'GitHub', icon: 'branch', text: 'One connection for all the server. The designs go to their repositories as pull requests, and each one chooses its own in Export.' },
    ],
  },
]
