import { OF_FEATURE_DEFINITIONS, OfControlError } from 'openflare-control'
import { z } from 'zod'
import { parse } from './admin/context.js'
import { blockedInternalNetworkHost } from './outboundUrl.js'

/** Stable URL-safe extension id used in `/ext/<id>` and as the JWT audience. */
export const extensionIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'extension id must be lowercase alphanumeric or hyphen')

const featureIds = new Set<string>(OF_FEATURE_DEFINITIONS.map((definition) => definition.id))
// eslint-disable-next-line no-control-regex -- reject control characters
const noControlCharacters = (value: string) => !/[\u0000-\u001f\u007f]/.test(value)

function decodePathSegment(segment: string): string | null {
  let out = segment
  for (let index = 0; index < 3; index++) {
    let next
    try {
      next = decodeURIComponent(out)
    } catch {
      // ignore: malformed percent encoding is a rejection verdict, not a failure
      return null
    }
    if (next === out) return out
    out = next
  }
  return null
}

function extensionRelativePath(value: string): boolean {
  if (!value.startsWith('/') || value.includes('\\') || value.includes('?') || value.includes('#'))
    return false
  return value.split('/').every((segment) => {
    if (!segment) return true
    const decoded = decodePathSegment(segment)
    return (
      decoded !== null &&
      decoded !== '.' &&
      decoded !== '..' &&
      !decoded.includes('/') &&
      !decoded.includes('\\')
    )
  })
}

const navPathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => noControlCharacters(value) && extensionRelativePath(value), {
    message: 'navigation path must be an absolute path inside the extension',
  })

export const extensionNavItemSchema = z.strictObject({
  key: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'navigation key must be lowercase alphanumeric or hyphen'),
  label: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .refine(noControlCharacters, { message: 'navigation label must not contain controls' }),
  path: navPathSchema.default('/'),
  feature: z.string().optional(),
})

export const extensionManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: extensionIdSchema,
  name: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .refine(noControlCharacters, { message: 'extension name must not contain controls' }),
  feature: z.string().default('extensions'),
  ui: z.strictObject({
    baseUrl: z.string().min(1).max(2048),
  }),
  navItems: z.array(extensionNavItemSchema).max(20).default([]),
})

export const publicExtensionManifestSchema = z.strictObject({
  id: extensionIdSchema,
  name: z.string().min(1).max(80),
  feature: z.string(),
  navItems: z.array(extensionNavItemSchema).max(20),
})

export type ExtensionManifestInput = z.input<typeof extensionManifestSchema>
export type ExtensionManifest = Omit<z.output<typeof extensionManifestSchema>, 'ui'> & {
  ui: { baseUrl: string }
}

function invalidManifest(message: string): OfControlError {
  return new OfControlError(400, `Invalid extension manifest: ${message}`)
}

/** Canonicalize the registered base URL and apply the manifest-level SSRF
 *  invariant that can be decided before DNS: no credentials, query, fragment,
 *  public IP literal or metadata host. DNS answers are still vetted by the
 *  console at connect time because resolution is deployment-local. */
export function normalizeExtensionBaseUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw invalidManifest('ui.baseUrl must be a valid URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw invalidManifest('ui.baseUrl must use http or https')
  if (url.username || url.password) throw invalidManifest('ui.baseUrl must not carry credentials')
  if (url.search || url.hash) throw invalidManifest('ui.baseUrl must not carry a query or fragment')
  if (blockedInternalNetworkHost(url.hostname))
    throw invalidManifest('ui.baseUrl must resolve inside the internal network')
  if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`
  return url.toString()
}

function assertKnownFeature(id: string, field: string): void {
  if (!featureIds.has(id)) throw invalidManifest(`${field} names unknown feature ${id}`)
}

/** Validate and normalize a manifest. The stored document is canonical: the
 *  base URL ends in `/`, omitted nav paths are `/`, and every feature named by
 *  the document is a control feature operators can actually toggle. */
export function parseExtensionManifest(value: unknown): ExtensionManifest {
  const parsed = parse(extensionManifestSchema, value)
  assertKnownFeature(parsed.feature, 'feature')
  const seen = new Set<string>()
  for (const item of parsed.navItems) {
    if (seen.has(item.key)) throw invalidManifest(`duplicate navigation key ${item.key}`)
    seen.add(item.key)
    if (item.feature) assertKnownFeature(item.feature, `navItems.${item.key}.feature`)
  }
  return {
    ...parsed,
    ui: { baseUrl: normalizeExtensionBaseUrl(parsed.ui.baseUrl) },
  }
}

/** Public manifest facts the console navigation may render. Internal routing
 *  details — especially the base URL — deliberately stay out of this shape. */
export function publicExtensionManifest(manifest: ExtensionManifest) {
  return {
    id: manifest.id,
    name: manifest.name,
    feature: manifest.feature,
    navItems: manifest.navItems,
  }
}
