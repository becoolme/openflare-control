/**
 * Browser upload of a build context for an app (image build pipeline §9.1).
 *
 * This module is UI-independent: it builds the upload path, turns picked
 * files into packer inputs, and renders the size-refusal message that points
 * at the CLI. The packer itself lives in `buildContext.ts`; the XHR transport
 * that reports progress lives in `composables/useAppUpload.ts`.
 */
import type { BuildContextFileInput } from './buildContext'
import { formatBytes } from './format'

/** Upload endpoint for one app, scoped by cell, team and app name. The app
 *  does not need to exist yet: create-from-upload uses the same path. */
export function appUploadPath(cell: string, teamId: string, name: string): string {
  return (
    `/api/v1/cells/${encodeURIComponent(cell)}` +
    `/teams/${encodeURIComponent(teamId)}` +
    `/containers/${encodeURIComponent(name)}/uploads`
  )
}

export interface PickedFileLike {
  readonly name: string
  readonly size?: number
  readonly webkitRelativePath?: string
  arrayBuffer?: () => Promise<ArrayBuffer>
}

/**
 * Turn a file picker result into packer inputs. A `webkitdirectory` pick
 * prefixes every path with the selected folder name; that folder becomes the
 * context root, so the prefix is stripped when it is shared by every file.
 * A plain multi-file or archive pick keeps its file names.
 */
export function pickerBuildContextInputs(
  files: ArrayLike<PickedFileLike>
): BuildContextFileInput[] {
  const entries = Array.from(files).map((file) => {
    const path = file.webkitRelativePath || file.name
    return {
      path,
      name: file.name,
      kind: 'file' as const,
      size: file.size,
      arrayBuffer: file.arrayBuffer ? () => file.arrayBuffer!() : undefined,
    }
  })
  if (entries.length === 0) return entries
  const roots = new Set(entries.map((entry) => entry.path.split('/')[0]))
  const stripRoot = roots.size === 1 && entries.every((entry) => entry.path.includes('/'))
  if (!stripRoot) return entries
  return entries.map((entry) => ({
    ...entry,
    path: entry.path.slice(entry.path.indexOf('/') + 1),
  }))
}

/** True when the picked name looks like a build-context archive. */
export function isBuildContextArchive(name: string): boolean {
  return /\.(zip|tar\.gz|tgz)$/i.test(name)
}

/**
 * Refusal shown before any upload starts. It names the exact packed size, the
 * server cap, and the CLI command that can send a larger context.
 */
export function buildContextOversizeMessage(
  bytes: number,
  maxBytes: number,
  cliCommand: string,
  t?: (key: string, params?: Record<string, string | number>) => string
): string {
  if (t)
    return t('appUpload.oversize', {
      size: formatBytes(bytes),
      limit: formatBytes(maxBytes),
      command: cliCommand,
    })
  return (
    `This project packs to ${formatBytes(bytes)}, over the ${formatBytes(maxBytes)} upload limit. ` +
    `Nothing was uploaded. Remove large files (the packed size counts files after .dockerignore), ` +
    `or run \`${cliCommand}\` from a terminal to deploy a larger project.`
  )
}
