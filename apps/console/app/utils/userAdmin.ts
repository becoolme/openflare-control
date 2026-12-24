import type { ConsoleUser } from './accountLinks'

export type ConsoleUserRole = ConsoleUser['role']

export const PLATFORM_ROLES: readonly ConsoleUserRole[] = ['owner', 'admin', 'member']
export const USER_LOGIN_PATTERN = /^[a-z][a-z0-9_-]{0,62}$/

export function roleRank(role: string): number {
  if (role === 'owner') return 3
  if (role === 'admin') return 2
  return 1
}

export function isSelfUser(
  user: Pick<ConsoleUser, 'login'>,
  principalLogin: string | null | undefined
): boolean {
  return Boolean(principalLogin && user.login === principalLogin)
}

/** True when changing this user's role or disabling it would leave no other
 *  enabled owner. The plane refuses those changes as OF_LAST_OWNER. */
export function isLastEnabledOwner(
  user: Pick<ConsoleUser, 'login' | 'role'>,
  users: readonly Pick<ConsoleUser, 'login' | 'role' | 'disabled'>[]
): boolean {
  if (user.role !== 'owner') return false
  return !users.some(
    (other) => other.login !== user.login && other.role === 'owner' && !other.disabled
  )
}

export interface UserDetailsDraft {
  email: string
  displayName: string
}

export interface UserDetailsPatch {
  email?: string | null
  displayName?: string | null
}

/** Only changed fields are sent, and blank fields clear the stored value. */
export function userDetailsPatch(
  user: Pick<ConsoleUser, 'email' | 'displayName'>,
  draft: UserDetailsDraft
): UserDetailsPatch | null {
  const patch: UserDetailsPatch = {}
  const email = draft.email.trim().toLowerCase()
  const currentEmail = user.email?.trim().toLowerCase() ?? ''
  if (email !== currentEmail) patch.email = email === '' ? null : email
  const displayName = draft.displayName.trim()
  const currentDisplayName = user.displayName?.trim() ?? ''
  if (displayName !== currentDisplayName)
    patch.displayName = displayName === '' ? null : displayName
  return Object.keys(patch).length > 0 ? patch : null
}
