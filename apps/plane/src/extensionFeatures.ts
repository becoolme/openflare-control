import { extensionManifestV1, type OfFeatureDefinition } from 'openflare-control'

export interface ExtensionFeatureRow {
  id: string
  status: string
  manifest: unknown
  offline?: boolean
}

/**
 * Project registered extensions' manifests into feature definitions. Each
 * declared feature is instance-scoped, default off and available only while
 * its owning extension is registered and not offline/unhealthy; otherwise the
 * resolver reports `extension_missing`.
 */
export function extensionFeatureSet(
  extensions: readonly ExtensionFeatureRow[],
  coreIds: ReadonlySet<string>
): { definitions: OfFeatureDefinition[]; availability: Record<string, boolean> } {
  const definitions: OfFeatureDefinition[] = []
  const seen = new Set(coreIds)
  const availability: Record<string, boolean> = {}
  for (const extension of extensions) {
    availability[extension.id] =
      extension.offline !== true &&
      (extension.status === 'healthy' || extension.status === 'degraded')
    const parsed = extensionManifestV1.safeParse(extension.manifest)
    if (!parsed.success) continue
    for (const feature of parsed.data.features) {
      if (seen.has(feature.id)) continue
      seen.add(feature.id)
      definitions.push({
        id: feature.id,
        stage: feature.stage,
        default: false,
        scopes: ['instance'],
        dependsOn: [],
        requires: { extension: extension.id },
        owns: {
          navItems: [],
          consoleRoutes: [],
          apiRoutes: [],
          backgroundJobs: [],
          mcpTools: [],
        },
      })
    }
  }
  return { definitions, availability }
}
