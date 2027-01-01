import type { InterpolationParams } from '~/composables/useI18n'

/** Version fields used by selectors and deployment rows. */
export interface VersionLabelInput {
  versionId: string
  createdAt?: string | null
  changeNote?: string | null
  isActive?: boolean | null
  status?: string | null
}

export type VersionLabelTranslator = (key: string, params?: InterpolationParams) => string

function validDate(iso: string | null | undefined, locale?: string): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString(locale)
}

/** Active marker for rows predating or omitting the explicit `isActive` flag. */
export function versionIsActive(version: VersionLabelInput): boolean {
  if (typeof version.isActive === 'boolean') return version.isActive
  return version.status === 'ACTIVE'
}

/** Human-facing version name: date, change note and active marker. */
export function versionNameLabel(
  version: VersionLabelInput,
  t: VersionLabelTranslator,
  locale?: string
): string {
  const parts: string[] = []
  const date = validDate(version.createdAt, locale)
  if (date) parts.push(date)
  const note = version.changeNote?.trim()
  if (note) parts.push(note)
  if (versionIsActive(version)) parts.push(t('versionLabel.active'))
  return parts.join(' · ')
}

/** Select label with the opaque version ID last as secondary detail. */
export function versionOptionLabel(
  version: VersionLabelInput,
  t: VersionLabelTranslator,
  locale?: string
): string {
  const name = versionNameLabel(version, t, locale)
  return name ? `${name} · ${version.versionId}` : version.versionId
}

/** Actor ID shown in version records, split into a display name and raw ID. */
export function versionActorLabel(
  createdById: string,
  t: VersionLabelTranslator
): { name: string; id: string } {
  if (createdById.startsWith('member:')) {
    const login = createdById.slice('member:'.length)
    return { name: login || createdById, id: createdById }
  }
  if (createdById.startsWith('token:')) {
    return { name: t('versionActor.workerToken'), id: createdById }
  }
  if (createdById.startsWith('git-job:')) {
    return { name: t('versionActor.gitDeployment'), id: createdById }
  }
  if (createdById === 'plane-api' || createdById === 'plane') {
    return { name: t('versionActor.system'), id: createdById }
  }
  return { name: createdById, id: createdById }
}
