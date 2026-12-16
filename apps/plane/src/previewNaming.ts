import { createHash } from 'node:crypto'

/** Worker-name / hostname-label shape reserved for pull request previews. */
export const PREVIEW_LABEL = /^pr-[0-9]+--/

/** Worker-name / hostname-label shape reserved for saved-version previews. */
export const VERSION_PREVIEW_LABEL = /^vp-[a-z0-9-]*-[0-9a-f]{8}-[a-z0-9]+(?:-[a-z0-9]+)*$/

export const isPreviewWorkerName = (name: string): boolean => PREVIEW_LABEL.test(name)

export const isVersionPreviewWorkerName = (name: string): boolean =>
  VERSION_PREVIEW_LABEL.test(name)

export const isAnyPreviewWorkerName = (name: string): boolean =>
  isPreviewWorkerName(name) || isVersionPreviewWorkerName(name)

/**
 * `pr-<n>--<worker>` bounded to one 63-byte DNS label. A long name keeps a
 * prefix of the worker name plus an 8-hex digest of the full name, so two
 * workers sharing a long prefix never collide.
 */
export function previewWorkerName(prNumber: number, workerName: string): string {
  const full = `pr-${prNumber}--${workerName}`
  if (full.length <= 63) return full
  const digest = createHash('sha256').update(workerName).digest('hex').slice(0, 8)
  const room = 63 - `pr-${prNumber}--`.length - 1 - digest.length
  const prefix = workerName.slice(0, Math.max(0, room)).replace(/-+$/, '')
  return `pr-${prNumber}--${prefix ? `${prefix}-` : ''}${digest}`
}

/**
 * Deterministic, reserved DNS label for a saved-version preview:
 * `vp-<version-slug>-<digest>-<worker>`, bounded to one 63-byte label.
 * Hostnames are global while Worker names are per team and version ids are
 * chosen by the client, so the digest covers the team id, the worker name
 * and the version id: two teams, two workers sharing a version id, or two
 * versions sharing a long safe prefix never derive the same label. The slug
 * falls back to `v` when the version id has no `[a-z0-9]` characters, so
 * every generated label keeps the reserved VERSION_PREVIEW_LABEL shape. The
 * label stays a canonical Worker name (single hyphens only), because the
 * preview Worker itself must pass the runtime worker-name rule.
 */
export function versionPreviewWorkerName(
  teamId: string,
  versionId: string,
  workerName: string
): string {
  const digest = createHash('sha256')
    .update(`${teamId}\n${workerName}\n${versionId}`)
    .digest('hex')
    .slice(0, 8)
  const slug =
    versionId
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'v'
  const build = (slugPart: string, workerPart: string) => `vp-${slugPart}-${digest}-${workerPart}`
  let slugPart = slug
  let workerPart = workerName
  while (build(slugPart, workerPart).length > 63) {
    if (slugPart.length > 8) {
      slugPart = slugPart.slice(0, -1).replace(/-+$/, '')
    } else if (workerPart.length > 8) {
      workerPart = workerPart.slice(0, -1).replace(/-+$/, '')
    } else {
      break
    }
  }
  return build(slugPart, workerPart)
}

export const previewTokenSha256 = (token: string): string =>
  createHash('sha256').update(token).digest('hex')
