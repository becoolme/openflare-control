/**
 * Shared view types for the app-build detection preview.
 *
 * Both preview endpoints (upload build context and GitHub repository) return
 * the same `planAppBuild` result the console runs on a locally packed context,
 * so the console component that renders it takes the common envelope instead
 * of a hand-written duplicate.
 */
import {
  isAppBuildReadableFile,
  planAppBuild,
  type AppBuildPlanResult,
  type AppBuildSettings,
} from 'openflare-app-build'
import { translate } from '~/composables/useI18n'
import type {
  ContainerBuildSummary,
  ContainerUploadDetectionPreview,
  GitDetectionPreview,
} from '~/types/generated/plane-openapi.v1'
import type { PackedBuildContext } from './buildContext'

/** The `planAppBuild` envelope for a context the console already packed. */
export interface LocalAppBuildPlanPreview {
  readonly plan: AppBuildPlanResult
}

/** Result of an upload, GitHub or locally packed app-build detection run. */
export type AppBuildDetectionPreview =
  ContainerUploadDetectionPreview | GitDetectionPreview | LocalAppBuildPlanPreview

/** The `{ ok, plan?, error? }` envelope of the pure planner. */
export type AppBuildPlanOutcome = AppBuildPlanResult

/** A successful plan: strategy, generated Dockerfile and evidence. */
export type AppBuildPlanSummary = Extract<AppBuildPlanResult, { ok: true }>['plan']

/** Detection metadata reported for a generated strategy. */
export type AppBuildDetectionSummary = NonNullable<AppBuildPlanSummary['detection']>

/** Validated app-build overrides stored on a build. */
export type AppBuildOverrides = ContainerBuildSummary['overrides']

export type AppFramework = NonNullable<AppBuildDetectionSummary['framework']>

/**
 * Run the shared app-build detector on the packed file list, before anything
 * is uploaded. Only allowlisted detector inputs are decoded; every other path
 * returns `null` to the reader.
 */
export async function planPackedBuildContext(
  packed: Pick<PackedBuildContext, 'files'>,
  settings: AppBuildSettings = {}
): Promise<AppBuildPlanResult> {
  const decoder = new TextDecoder('utf-8')
  const byPath = new Map(packed.files.map((file) => [file.path, file.data] as const))
  return planAppBuild(
    {
      files: packed.files.map((file) => file.path),
      read: async (path) => {
        if (!isAppBuildReadableFile(path)) return null
        const data = byPath.get(path)
        return data ? decoder.decode(data) : null
      },
    },
    settings
  )
}

// i18n-ignore: framework product names; `static` is localized in appFrameworkLabel
const FRAMEWORK_LABELS: Record<AppFramework, string> = {
  nuxt: 'Nuxt',
  next: 'Next.js',
  sveltekit: 'SvelteKit',
  astro: 'Astro',
  'vite-spa': 'Vite SPA',
  cra: 'Create React App',
  angular: 'Angular',
  node: 'Node.js',
  python: 'Python',
  go: 'Go',
  static: 'Static site',
}

/** Human label for a detected or overridden framework. */
export function appFrameworkLabel(
  framework: string | null | undefined,
  t?: (key: string) => string
): string {
  const english = (key: string) => translate('en', key)
  const tr = t ?? english
  if (!framework) return tr('appBuildDetection.framework.unknown')
  if (framework === 'static') return tr('appBuildDetection.framework.static')
  return FRAMEWORK_LABELS[framework as AppFramework] ?? framework
}

/** Evidence strings in display order, without duplicates or blanks. */
export function appBuildEvidence(
  source: { evidence?: readonly string[] | null } | null | undefined,
  detection?: { evidence?: readonly string[] | null } | null
): string[] {
  const entries = source?.evidence?.length ? source.evidence : (detection?.evidence ?? [])
  return [...new Set(entries.filter(Boolean))]
}
