/**
 * Pure helpers for the sealed per-app (container) build environment editor.
 * The plane refuses a public build argument whose name collides with a
 * sealed build-secret name with 400 `OF_BUILD_ARG_SECRET_COLLISION` before
 * enqueueing a build (image build pipeline §6); the console surfaces that
 * refusal next to the offending build variable instead of only as a global
 * banner.
 */
export const BUILD_ARG_SECRET_COLLISION_CODE = 'OF_BUILD_ARG_SECRET_COLLISION'

/** Name a collision message blames, from the plane's wording
 *  "Build argument <NAME> collides with a sealed build secret". */
export function buildArgCollisionName(message: string): string | null {
  return /Build argument ([A-Za-z_][A-Za-z0-9_]*) collides\b/.exec(message)?.[1] ?? null
}

/** The entry a collision refusal applies to: the name parsed from the
 *  message when it matches a current entry, otherwise the current entry
 *  named anywhere in the message, otherwise null (show the error globally). */
export function buildArgCollisionEntry(message: string, names: readonly string[]): string | null {
  const parsed = buildArgCollisionName(message)
  if (parsed && names.includes(parsed)) return parsed
  return names.find((name) => message.includes(name)) ?? null
}
