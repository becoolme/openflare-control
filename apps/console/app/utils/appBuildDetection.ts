/**
 * Shared view types for the app-build detection preview.
 *
 * Both preview endpoints (upload build context and GitHub repository) return
 * the same `planAppBuild` result, so the console component that renders it
 * takes one of those responses instead of a hand-written duplicate.
 */
import type {
  ContainerBuildSummary,
  ContainerUploadDetectionPreview,
  GitDetectionPreview,
} from '~/types/generated/plane-openapi.v1'

/** Result of an upload or GitHub app-build detection preview. */
export type AppBuildDetectionPreview = ContainerUploadDetectionPreview | GitDetectionPreview

/** The `{ ok, plan?, error? }` envelope of the pure planner. */
export type AppBuildPlanOutcome = AppBuildDetectionPreview['plan']

/** A successful plan: strategy, generated Dockerfile and evidence. */
export type AppBuildPlanSummary = NonNullable<AppBuildPlanOutcome['plan']>

/** Detection metadata reported for a generated strategy. */
export type AppBuildDetectionSummary = NonNullable<AppBuildPlanSummary['detection']>

/** Validated app-build overrides stored on a build. */
export type AppBuildOverrides = ContainerBuildSummary['overrides']

export type AppFramework = NonNullable<AppBuildDetectionSummary['framework']>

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
export function appFrameworkLabel(framework: string | null | undefined): string {
  if (!framework) return 'Unknown framework'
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
