import type { OfFeatureId } from 'openflare-control/features'
import { consoleRouteFeatureIds, isKnownFeatureId } from '~/utils/features'

/** Feature ownership for a concrete route. Registry path templates are the
 *  canonical inventory; page metadata covers ownership a path cannot express. */
export function ownedConsoleFeatures(to: { path: string; meta?: unknown }): OfFeatureId[] {
  const ids = consoleRouteFeatureIds(to.path)
  const metaFeature = (to.meta as { feature?: unknown } | undefined)?.feature
  if (
    typeof metaFeature === 'string' &&
    isKnownFeatureId(metaFeature) &&
    !ids.includes(metaFeature)
  )
    ids.push(metaFeature)
  return ids
}

/** Feature-owned routes disappear with their feature. Administrators get the
 *  reason and a way back to the setting; members get the same not-found shape
 *  as any other page that does not exist for them. A failed feature read is
 *  not a feature decision, so it fails open and the page's own read reports
 *  the outage instead of every owned route becoming a false negative. */
export default defineNuxtRouteMiddleware(async (to) => {
  const featureIds = ownedConsoleFeatures(to)
  if (featureIds.length === 0) return

  const features = useFeatures()
  await features.resolve()
  // A failed first read is not a feature decision. After a successful read,
  // a later refresh failure keeps the last known state like the rest of the
  // console rather than reopening a feature that was already known disabled.
  if (features.error.value && !features.loaded.value) return
  const disabled = featureIds.filter((id) => !features.on(id))
  if (disabled.length === 0) return

  const auth = useConsoleAuth()
  await auth.refresh()
  if (auth.legacyBasicAuth.value || auth.principal.value?.kind === 'admin') {
    return navigateTo({ path: '/feature-off', query: { feature: disabled[0] } }, { replace: true })
  }
  return navigateTo({ path: '/not-found' }, { replace: true })
})
