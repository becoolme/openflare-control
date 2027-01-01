/**
 * Application catalog template integration.
 *
 * Recipes are compile artifacts in a catalog bundle. Operators can supply
 * their own bundle through OPENFLARE_APP_CATALOG_FILE; without it the plane
 * falls back to the curated bundle shipped beside this module
 * (appCatalog.default.v1.json), and when even that is absent the catalog is
 * simply empty. Plane materializes templates into the ordinary
 * standalone-container create body; neither plane nor cells execute Docker
 * Compose. Generated helper values are represented by tokens in the bundle
 * and are created with fresh randomness for each deployment.
 */
import { createHash, createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { CONTAINER_NAME_RE, OfControlError } from 'openflare-control'
import {
  containerName,
  envName,
  envValue,
  volumeName,
  type CreateContainerInput,
} from './containerSpec.js'
import { orderByDependencies } from './dependencyOrder.js'

const projectSlug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
const templateId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
const templateValues = z
  .record(envName, envValue)
  .refine((value) => Object.keys(value).length <= 128, 'too many template values')
const volumeSizes = z
  .record(volumeName, z.number().int().min(1).max(100))
  .refine((value) => Object.keys(value).length <= 8, 'too many volume sizes')
/** Per-service overrides of a multi-service (stack) template. */
const serviceTemplateInput = z
  .object({
    values: templateValues.optional(),
    volumes: volumeSizes.optional(),
  })
  .strict()

const catalogTemplateInput = z
  .object({
    /**
     * Overrides for the materialized environment entries. Keys share one
     * namespace; whether an entry is stored as a var or secret is decided
     * by the recipe, not by the caller.
     */
    values: templateValues.optional(),
    /** Per-volume size overrides keyed by the compiled volume name. */
    volumes: volumeSizes.optional(),
    /**
     * Stack templates only: values and volumes keyed by service. A stack
     * rejects the top-level `values` / `volumes`; a single-service template
     * rejects this field.
     */
    services: z
      .record(z.string().min(1).max(63), serviceTemplateInput)
      .refine((value) => Object.keys(value).length <= 32, 'too many services')
      .optional(),
    /** Custom routes. `portName` defaults to the corresponding catalog domain request. */
    domains: z
      .array(
        z
          .object({
            hostname: z.string().min(1).max(253),
            portName: z.string().min(1).max(64).optional(),
            /** Stack templates only: the service to route to. Defaults to the primary. */
            service: z.string().min(1).max(63).optional(),
          })
          .strict()
      )
      .max(32)
      .optional(),
    /** Default: enabled when the template declares at least one web domain. */
    autoDomain: z.boolean().optional(),
  })
  .strict()
  .refine(
    (value) => !(value.autoDomain === true && (value.domains?.length ?? 0) > 0),
    'autoDomain cannot be combined with explicit custom template domains'
  )

export const createFromCatalogTemplateInput = z
  .object({
    name: containerName,
    project: projectSlug.optional(),
    environment: projectSlug.optional(),
    template: z
      .object({
        source: z.literal('catalog'),
        id: templateId,
      })
      .strict(),
    templateInput: catalogTemplateInput.optional(),
    instance: z
      .union([
        z.string().min(1).max(32),
        z
          .object({
            vcpuMicros: z.number().int(),
            memoryMib: z.number().int(),
            diskMb: z.number().int(),
          })
          .strict(),
      ])
      .optional(),
  })
  .strict()
export type CreateFromCatalogTemplateInput = z.infer<typeof createFromCatalogTemplateInput>

const tokenSchema = z
  .looseObject({
    token: z.string().regex(/^__OPENFLARE_GENERATED_\d+__$/),
    helper: z.enum([
      'domain',
      'password',
      'base64',
      'hash',
      'uuid',
      'timestampms',
      'timestamps',
      'randomPort',
      'jwt',
      'username',
      'email',
      'serviceHost',
    ]),
    sensitive: z.boolean(),
    /** serviceHost only: the stack service key whose container host this token names. */
    service: z.string().optional(),
    length: z.number().int().positive().optional(),
    bytes: z.number().int().positive().optional(),
    at: z.string().optional(),
    secret: z.unknown().optional(),
    payload: z.unknown().optional(),
  })
  .strict()
  .refine(
    (token) => token.helper !== 'password' || token.length === undefined || token.length >= 16,
    'password tokens must be at least 16 characters'
  )
export type CatalogToken = z.infer<typeof tokenSchema>

const envEntrySchema = z.looseObject({ name: z.string(), value: z.string() })
const recipeSchema = z
  .looseObject({
    image: z.string(),
    command: z.array(z.string()).optional(),
    args: z.array(z.string()).optional(),
    env: z.array(envEntrySchema),
    secrets: z.array(envEntrySchema),
    ports: z.array(
      z.looseObject({
        name: z.string(),
        containerPort: z.number().int(),
        protocol: z.enum(['http', 'tcp']),
      })
    ),
    instance: z.string(),
    replicas: z.number().int(),
    restartPolicy: z.enum(['always', 'onFailure']),
    readonlyRootfs: z.boolean().optional(),
    volumes: z.array(
      z.looseObject({
        name: z.string(),
        mountPath: z.string(),
        readOnly: z.boolean(),
        sizeGb: z.number().int(),
      })
    ),
    autoDomain: z.boolean(),
    domainRequests: z.array(
      z.looseObject({
        requestedHost: z.string(),
        portName: z.string(),
        path: z.string().optional(),
      })
    ),
    tokens: z.array(tokenSchema),
    inputPlaceholders: z
      .array(z.looseObject({ key: z.string(), placeholder: z.string() }))
      .optional(),
    settings: z.array(
      z.looseObject({
        key: z.string(),
        kind: z.enum(['env', 'secret']),
        sensitive: z.boolean(),
        required: z.boolean(),
        inputPlaceholder: z.boolean().optional(),
        generated: z.boolean(),
        value: z.string(),
      })
    ),
  })
  .strict()

const stackServiceSchema = z
  .looseObject({
    key: z.string().regex(CONTAINER_NAME_RE),
    primary: z.boolean().optional(),
    dependsOn: z.array(z.string()),
    recipe: recipeSchema,
  })
  .strict()

const stackSchema = z
  .looseObject({
    tokens: z.array(tokenSchema),
    services: z.array(stackServiceSchema).min(1),
  })
  .strict()
export type CatalogStack = z.infer<typeof stackSchema>
export type CatalogStackService = CatalogStack['services'][number]

const templateSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  version: z.string().optional(),
  description: z.string().optional(),
  logo: z.string().nullable().optional(),
  tags: z.array(z.string()).optional(),
  status: z.enum([
    'compatible-current',
    'blocked-platform',
    'unsupported-network',
    'unsupported-by-design',
    'invalid-upstream',
  ]),
  verification: z.looseObject({ status: z.string(), evidence: z.array(z.unknown()) }),
  features: z.looseObject({
    serviceCount: z.number().int(),
    activeServiceCount: z.number().int(),
    multiService: z.boolean(),
  }),
  diagnostics: z.array(
    z.looseObject({
      severity: z.string(),
      code: z.string(),
      message: z.string(),
      service: z.string().optional(),
      directive: z.string().optional(),
      optional: z.boolean().optional(),
    })
  ),
  recipe: recipeSchema.optional(),
  stack: stackSchema.optional(),
})

const catalogSchema = z.looseObject({
  schemaVersion: z.literal(1),
  source: z.looseObject({
    repository: z.string(),
    revision: z.string().regex(/^[0-9a-f]{40}$/),
    license: z.string(),
    contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  templates: z.array(templateSchema),
})
type Catalog = z.infer<typeof catalogSchema>
type CatalogTemplate = Catalog['templates'][number]

let catalogCache: { file: string | undefined; catalog: Catalog } | null = null

function emptyCatalog(): Catalog {
  return {
    schemaVersion: 1,
    source: {
      repository: '',
      revision: '0'.repeat(40),
      license: '',
      contentSha256: '0'.repeat(64),
    },
    templates: [],
  }
}

function validateStack(id: string, stack: CatalogStack) {
  const keys = new Set<string>()
  for (const service of stack.services) {
    if (keys.has(service.key))
      throw new Error(`catalog template ${id} has duplicate service ${service.key}`)
    keys.add(service.key)
  }
  const primaries = stack.services.filter((service) => service.primary === true)
  if (primaries.length !== 1)
    throw new Error(`catalog template ${id} must have exactly one primary service`)
  for (const service of stack.services)
    for (const dep of service.dependsOn)
      if (!keys.has(dep))
        throw new Error(`catalog template ${id} service ${service.key} depends on unknown ${dep}`)

  // Depth-first search; a node reached again while still on the stack is a cycle.
  const state = new Map<string, 'visiting' | 'done'>()
  const deps = new Map(stack.services.map((service) => [service.key, service.dependsOn]))
  const visit = (key: string) => {
    if (state.get(key) === 'done') return
    if (state.get(key) === 'visiting')
      throw new Error(`catalog template ${id} has a dependsOn cycle through ${key}`)
    state.set(key, 'visiting')
    for (const dep of deps.get(key) ?? []) visit(dep)
    state.set(key, 'done')
  }
  for (const key of keys) visit(key)

  const stackTokens = new Set(stack.tokens.map((token) => token.token))
  if (stackTokens.size !== stack.tokens.length)
    throw new Error(`catalog template ${id} repeats a stack token`)
  for (const service of stack.services)
    for (const token of service.recipe.tokens)
      if (stackTokens.has(token.token))
        throw new Error(
          `catalog template ${id} token ${token.token} is declared at stack and service level`
        )
  for (const token of [...stack.tokens, ...stack.services.flatMap((s) => s.recipe.tokens)]) {
    if (token.helper === 'serviceHost' && (!token.service || !keys.has(token.service)))
      throw new Error(
        `catalog template ${id} serviceHost token ${token.token} names an unknown service`
      )
  }
}

/**
 * Sensitive tokens (token.sensitive, the same flag that decides
 * generatedSecrets) may only be materialized into secrets, never into env,
 * command, args or domain requests, where they would be readable.
 */
function validateSensitiveTokenPlacement(
  id: string,
  recipe: z.infer<typeof recipeSchema>,
  stackTokens: CatalogToken[]
) {
  const sensitive = [...stackTokens, ...recipe.tokens]
    .filter((token) => token.sensitive)
    .map((token) => token.token)
  if (sensitive.length === 0) return
  const exposed = [
    ...recipe.env.map((entry) => entry.value),
    ...(recipe.command ?? []),
    ...(recipe.args ?? []),
    ...recipe.domainRequests.map((request) => request.requestedHost),
    ...recipe.settings.filter((s) => s.kind === 'env').map((s) => s.value),
  ]
  for (const value of exposed)
    for (const token of sensitive)
      if (value.includes(token))
        throw new Error(`catalog template ${id} uses sensitive token ${token} outside secrets`)
}

/** The stack of a multi-service template, or null for a single-service one. */
export function catalogStackOf(template: CatalogTemplate): CatalogStack | null {
  return template.stack ?? null
}

/**
 * The catalog is operator-supplied data, not part of the plane build: point
 * OPENFLARE_APP_CATALOG_FILE at a bundle JSON. Without it the catalog is
 * simply empty and every template lookup misses.
 */
function loadCatalog(): Catalog {
  const file = process.env.OPENFLARE_APP_CATALOG_FILE
  if (catalogCache && catalogCache.file === file) return catalogCache.catalog
  const bundled = fileURLToPath(new URL('./appCatalog.default.v1.json', import.meta.url))
  const resolved = file ?? (existsSync(bundled) ? bundled : undefined)
  if (!resolved) {
    catalogCache = { file, catalog: emptyCatalog() }
    return catalogCache.catalog
  }
  const raw = readFileSync(resolved, 'utf8')
  const parsed = catalogSchema.safeParse(JSON.parse(raw))
  if (!parsed.success) throw new Error(`invalid application catalog bundle: ${parsed.error}`)
  if (!file) {
    // The bundled catalog is the platform's own data rather than an operator
    // attestation, so its integrity metadata is derived from the bytes on
    // disk instead of trusting whatever the file claims about itself.
    const digest = createHash('sha256').update(raw).digest('hex')
    parsed.data.source = {
      repository: 'openflare-control/bundled',
      revision: digest.slice(0, 40),
      license: parsed.data.source.license,
      contentSha256: digest,
    }
  }
  const ids = new Set<string>()
  for (const template of parsed.data.templates) {
    if (ids.has(template.id)) throw new Error(`duplicate catalog template id ${template.id}`)
    ids.add(template.id)
    if (template.recipe && template.stack)
      throw new Error(`catalog template ${template.id} carries both a recipe and a stack`)
    if (template.status === 'compatible-current' && !template.recipe && !template.stack)
      throw new Error(`compatible catalog template ${template.id} has no recipe`)
    if (template.status !== 'compatible-current' && (template.recipe || template.stack))
      throw new Error(`unsupported catalog template ${template.id} carries a recipe`)
    if (template.stack) validateStack(template.id, template.stack)
    if (template.recipe?.tokens.some((token) => token.helper === 'serviceHost'))
      throw new Error(
        `catalog template ${template.id} uses a serviceHost token outside a stack template`
      )
    // Blocked templates describe multi-service upstreams without carrying a stack.
    if (
      template.status === 'compatible-current' &&
      template.features.multiService !== Boolean(template.stack)
    )
      throw new Error(`catalog template ${template.id} features.multiService disagrees with stack`)
    if (template.stack && template.features.serviceCount !== template.stack.services.length)
      throw new Error(`catalog template ${template.id} features.serviceCount disagrees with stack`)
    for (const recipe of template.stack
      ? template.stack.services.map((service) => service.recipe)
      : template.recipe
        ? [template.recipe]
        : [])
      validateSensitiveTokenPlacement(template.id, recipe, template.stack?.tokens ?? [])
  }
  catalogCache = { file, catalog: parsed.data }
  return parsed.data
}

/** Test hook: drop the cached bundle so the next read picks up a new file. */
export function resetCatalogCacheForTests() {
  catalogCache = null
}

export function catalogSource() {
  return { ...loadCatalog().source }
}

export function listCatalogTemplates(): readonly CatalogTemplate[] {
  return loadCatalog().templates
}

export function catalogTemplateById(id: string): CatalogTemplate | undefined {
  return loadCatalog().templates.find((template) => template.id === id)
}

const DIAGNOSTIC_SEVERITY_ORDER: Record<string, number> = {
  invalid: 0,
  hard: 1,
  network: 2,
  platform: 3,
}
const DIAGNOSTIC_CODE_ORDER: Record<string, number> = {
  'multi-service': 0,
  'startup-ordering': 1,
  'service-completed-successfully': 2,
  'exec-healthcheck': 3,
  'template-file-mounts': 4,
  'generated-file-mounts': 5,
}

function firstDiagnostics(template: CatalogTemplate, limit = 4) {
  return template.diagnostics
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => entry.optional !== true)
    .sort(
      (a, b) =>
        (DIAGNOSTIC_SEVERITY_ORDER[a.entry.severity] ?? 9) -
          (DIAGNOSTIC_SEVERITY_ORDER[b.entry.severity] ?? 9) ||
        (DIAGNOSTIC_CODE_ORDER[a.entry.code] ?? 20) - (DIAGNOSTIC_CODE_ORDER[b.entry.code] ?? 20) ||
        a.index - b.index
    )
    .slice(0, limit)
    .map(({ entry }) => ({
      severity: entry.severity,
      code: entry.code,
      message: entry.message,
      ...(entry.service ? { service: entry.service } : {}),
      ...(entry.directive ? { directive: entry.directive } : {}),
    }))
}

/** Every recipe a template deploys: its own, or one per stack service. */
function catalogRecipes(template: CatalogTemplate): z.infer<typeof recipeSchema>[] {
  return template.stack
    ? template.stack.services.map((s) => s.recipe)
    : template.recipe
      ? [template.recipe]
      : []
}

/** Public summary for the catalog list endpoint. */
export function catalogTemplateSummary(
  template: CatalogTemplate,
  capabilities: { standaloneContainers: boolean; containerTcpPorts: boolean }
) {
  const recipes = catalogRecipes(template)
  const needsTcp = recipes.some((recipe) => recipe.ports.some((port) => port.protocol === 'tcp'))
  const compatible = template.status === 'compatible-current' && recipes.length > 0
  const available =
    compatible && capabilities.standaloneContainers && (!needsTcp || capabilities.containerTcpPorts)
  let unavailableReason: string | undefined
  if (!compatible) unavailableReason = template.status
  else if (!capabilities.standaloneContainers)
    unavailableReason = 'standalone_containers_unsupported'
  else if (needsTcp && !capabilities.containerTcpPorts)
    unavailableReason = 'container_tcp_ports_unsupported'
  return {
    id: template.id,
    name: template.name,
    ...(template.version === undefined ? {} : { version: template.version }),
    description: template.description ?? '',
    logo: template.logo ?? null,
    tags: template.tags ?? [],
    status: template.status,
    verification: template.verification.status,
    serviceCount: template.features.activeServiceCount,
    multiService: template.features.multiService,
    available,
    ...(unavailableReason ? { unavailableReason } : {}),
    reasons: firstDiagnostics(template),
  }
}

function displayTokens(
  value: string,
  tokens: CatalogToken[],
  inputPlaceholders: readonly { key: string; placeholder: string }[] = []
): string {
  let out = value
  for (const token of tokens) {
    const label =
      token.helper === 'domain'
        ? '<automatic hostname>'
        : token.helper === 'password'
          ? '<generated password>'
          : token.helper === 'base64' || token.helper === 'hash' || token.helper === 'jwt'
            ? '<generated secret>'
            : `<generated ${token.helper}>`
    out = out.replaceAll(token.token, label)
  }
  for (const input of inputPlaceholders) out = out.replaceAll(input.placeholder, '')
  return out.replace(/openflare-required-[a-z0-9-]+/g, '')
}

/**
 * Detail of one recipe. `sharedTokens` are the stack-level tokens (shown by
 * label, never by value) and `lockedKeys` the settings that may not be
 * overridden because they embed a shared or serviceHost token.
 */
function catalogRecipeDetail(
  recipe: z.infer<typeof recipeSchema>,
  sharedTokens: CatalogToken[] = [],
  lockedKeys: ReadonlySet<string> = new Set()
) {
  const tokens = [...sharedTokens, ...recipe.tokens]
  const inputPlaceholders = recipe.inputPlaceholders ?? []
  return {
    image: recipe.image,
    ports: recipe.ports,
    volumes: recipe.volumes,
    autoDomain: recipe.autoDomain,
    domainRequests: recipe.domainRequests.map((request) => ({
      ...request,
      requestedHost: displayTokens(request.requestedHost, tokens, inputPlaceholders),
    })),
    settings: recipe.settings.map((setting) => ({
      key: setting.key,
      kind: setting.kind,
      sensitive: setting.sensitive,
      required: setting.required,
      inputPlaceholder: setting.inputPlaceholder === true,
      generated: setting.generated,
      editable:
        !lockedKeys.has(setting.key) &&
        !recipe.tokens.some(
          (token) => token.helper === 'domain' && setting.value.includes(token.token)
        ),
      defaultValue: setting.sensitive
        ? null
        : displayTokens(setting.value, tokens, inputPlaceholders),
    })),
  }
}

/** Public detail for one template. Values are display defaults, never materialized user state. */
export function catalogTemplateDetail(
  template: CatalogTemplate,
  capabilities: { standaloneContainers: boolean; containerTcpPorts: boolean }
) {
  const summary = catalogTemplateSummary(template, capabilities)
  const stack = catalogStackOf(template)
  return {
    ...summary,
    verificationEvidence: template.verification.evidence,
    features: template.features,
    diagnostics: template.diagnostics,
    ...(template.recipe ? { recipe: catalogRecipeDetail(template.recipe) } : {}),
    ...(stack
      ? {
          stack: {
            services: stack.services.map((service) => ({
              key: service.key,
              primary: service.primary === true,
              dependsOn: service.dependsOn,
              recipe: catalogRecipeDetail(
                service.recipe,
                stack.tokens,
                lockedCatalogKeys(stack, service.key)
              ),
            })),
          },
        }
      : {}),
  }
}

const PASSWORD_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'

function generatePassword(length: number): string {
  let out = ''
  for (let index = 0; index < length; index++)
    out += PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)]
  return out
}

function safeBase64(value: string): string {
  return value.replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
}

function objectToJwtBase64(value: unknown): string {
  return safeBase64(Buffer.from(JSON.stringify(value), 'utf8').toString('base64'))
}

function generateJwt(token: CatalogToken): string {
  if (token.length) return randomBytes(token.length).toString('hex')
  const now = Math.floor(Date.now() / 1000)
  const exp = Math.floor(new Date('2030-01-01T00:00:00Z').getTime() / 1000)
  const encodedHeader = objectToJwtBase64({ alg: 'HS256', typ: 'JWT' })
  const payload =
    token.payload && typeof token.payload === 'object' && !Array.isArray(token.payload)
      ? (token.payload as Record<string, unknown>)
      : {}
  const encodedPayload = objectToJwtBase64({
    iat: now,
    exp,
    iss: 'openflare',
    ...payload,
  })
  const secret =
    typeof token.secret === 'string' && token.secret
      ? token.secret
      : randomBytes(32).toString('hex')
  const signature = safeBase64(
    createHmac('SHA256', secret).update(`${encodedHeader}.${encodedPayload}`).digest('base64')
  )
  return `${encodedHeader}.${encodedPayload}.${signature}`
}

const GENERATED_TOKEN = /__OPENFLARE_GENERATED_\d+__/g

function generatedTokenReferences(token: CatalogToken): string[] {
  const { token: _name, ...definition } = token
  return JSON.stringify(definition).match(GENERATED_TOKEN) ?? []
}

function tokenReferenceClosureIndex(
  tokens: readonly CatalogToken[]
): (name: string) => ReadonlySet<string> {
  const direct = new Map(
    tokens.map((token) => [token.token, generatedTokenReferences(token)] as const)
  )
  const cache = new Map<string, ReadonlySet<string>>()
  const visit = (current: string, path: ReadonlySet<string>): ReadonlySet<string> => {
    if (path.has(current)) return new Set()
    const out = new Set<string>()
    const nextPath = new Set(path)
    nextPath.add(current)
    for (const dependency of direct.get(current) ?? []) {
      out.add(dependency)
      if (!direct.has(dependency)) continue
      for (const transitive of visit(dependency, nextPath)) out.add(transitive)
    }
    return out
  }
  return (name) => {
    const cached = cache.get(name)
    if (cached) return cached
    const closure = visit(name, new Set())
    cache.set(name, closure)
    return closure
  }
}

/**
 * A JWT signed with a key that is readable in the operator catalog could be
 * forged for every deployment of the template. A catalog-supplied signing
 * secret is therefore accepted only when it references sensitive tokens that
 * this expansion already generated; a forward reference would otherwise sign
 * with the literal, public placeholder.
 */
function assertJwtSecretIsGenerated(
  templateId: string,
  token: CatalogToken,
  generated: ReadonlyMap<string, CatalogToken>
): void {
  if (token.helper !== 'jwt' || token.length) return
  if (typeof token.secret !== 'string' || token.secret === '') return
  const referenced = token.secret.match(GENERATED_TOKEN) ?? []
  if (referenced.length > 0 && referenced.every((name) => generated.get(name)?.sensitive === true))
    return
  throw new OfControlError(
    422,
    `Catalog template '${templateId}' signs a generated JWT with a secret that is not generated for this deployment`,
    'OF_TEMPLATE_UNSUPPORTED'
  )
}

function substituteTokens(value: unknown, replacements: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string') {
    let out = value
    for (const [token, replacement] of replacements) out = out.replaceAll(token, replacement)
    return out
  }
  if (Array.isArray(value)) return value.map((entry) => substituteTokens(entry, replacements))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, substituteTokens(entry, replacements)])
    )
  }
  return value
}

/** Generate a fresh value for a self-contained catalog token during stack
 * rotation. Tokens whose definition references other generated values cannot
 * be regenerated from the token alone; the rotation API requires an explicit
 * replacement for those rather than signing or rendering with a public
 * placeholder. */
export function regenerateCatalogTokenValue(token: CatalogToken): string {
  if (token.helper === 'domain' || token.helper === 'serviceHost')
    throw new OfControlError(
      409,
      `Shared value helper '${token.helper}' cannot be rotated`,
      'OF_STACK_VALUE_NOT_ROTATABLE'
    )
  if (generatedTokenReferences(token).length > 0)
    throw new OfControlError(
      409,
      'This shared value is derived from other generated values; provide an explicit replacement value',
      'OF_STACK_VALUE_NOT_ROTATABLE'
    )
  return generateTokenValue(token, new Map(), () => {
    throw new OfControlError(
      409,
      `Shared value helper '${token.helper}' cannot be rotated`,
      'OF_STACK_VALUE_NOT_ROTATABLE'
    )
  })
}

function generateTokenValue(
  token: CatalogToken,
  replacements: ReadonlyMap<string, string>,
  domainValue: (token: CatalogToken) => string
): string {
  const resolved = substituteTokens(token, replacements) as CatalogToken
  switch (token.helper) {
    case 'domain':
      return domainValue(token)
    case 'password':
      return generatePassword(token.length ?? 16)
    case 'base64':
      return randomBytes(token.bytes ?? 32).toString('base64')
    case 'hash':
      return randomBytes(Math.ceil((token.length ?? 8) / 2))
        .toString('hex')
        .slice(0, token.length ?? 8)
    case 'uuid':
      return randomUUID()
    case 'timestampms':
      return (token.at ? new Date(token.at).getTime() : Date.now()).toString()
    case 'timestamps':
      return Math.round((token.at ? new Date(token.at).getTime() : Date.now()) / 1000).toString()
    case 'randomPort':
      return randomInt(0, 65535).toString()
    case 'jwt':
      return generateJwt(resolved)
    case 'username':
      return `user${randomBytes(4).toString('hex')}`
    case 'email':
      return `user${randomBytes(4).toString('hex')}@example.test`
    case 'serviceHost':
      // Resolved by stack expansion, which knows the container names.
      throw new Error(`serviceHost token ${token.token} is only valid in a stack template`)
  }
}

function scrubInputPlaceholders(
  value: unknown,
  inputPlaceholders: readonly { key: string; placeholder: string }[]
): unknown {
  if (typeof value === 'string') {
    // A missing upstream input invalidates the whole interpolated value, not
    // just the sentinel substring: `http://${DOMAIN}` must become blank, not
    // the syntactically invalid but non-empty string `http://`.
    if (inputPlaceholders.some((input) => value.includes(input.placeholder))) return ''
    return value.includes('openflare-required-') ? '' : value
  }
  if (Array.isArray(value))
    return value.map((entry) => scrubInputPlaceholders(entry, inputPlaceholders))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        scrubInputPlaceholders(entry, inputPlaceholders),
      ])
    )
  }
  return value
}

export interface ExpandedCatalogTemplate {
  readonly body: CreateContainerInput
  readonly templateId: string
  readonly major: string
  readonly generatedSecrets: readonly {
    /** Stack templates only: the service whose create body carries this secret. */
    readonly service?: string
    readonly name: string
    readonly value: string
  }[]
  /** Managed hostnames the create route must claim before publication. */
  readonly managedDomains: readonly { readonly hostname: string; readonly portName: string }[]
}

export interface CatalogSharedValueRef {
  /** Stable token name inside the catalog template; never the generated value. */
  readonly token: string
  readonly kind: 'env' | 'secret'
  readonly key: string
  /**
   * Materialized entry with non-shared tokens substituted and every shared
   * stack token left in place. Rendering it with replacement values
   * reconstructs the complete entry, including values embedded in connection
   * strings.
   */
  readonly template: string
}

export interface ExpandedCatalogService {
  readonly key: string
  readonly primary: boolean
  readonly dependsOn: readonly string[]
  readonly sharedValueRefs: readonly CatalogSharedValueRef[]
  readonly expanded: ExpandedCatalogTemplate
}

export interface ExpandedCatalogStack {
  readonly templateId: string
  readonly major: string
  /** Dependencies first; services with no ordering constraint are ordered by key. */
  readonly services: readonly ExpandedCatalogService[]
  readonly generatedSecrets: readonly {
    readonly service: string
    readonly name: string
    readonly value: string
  }[]
}

type CatalogRecipe = z.infer<typeof recipeSchema>

function invalid(message: string): never {
  throw new OfControlError(400, `Invalid request: ${message}`)
}

/** Everything one recipe expansion needs beyond the recipe itself. */
interface RecipeExpansionContext {
  /** Names the recipe in error messages: the template id, plus the service for stacks. */
  readonly label: string
  readonly templateId: string
  readonly containerName: string
  readonly project?: string
  readonly environment?: string
  readonly instance?: CreateFromCatalogTemplateInput['instance']
  readonly values: Readonly<Record<string, string>>
  readonly volumes: Readonly<Record<string, number>>
  /**
   * Custom domains routed to this recipe. `inputIndex` is the position in the
   * request (for error messages); `position` is the position among this
   * recipe's domains (for the positional portName default).
   */
  readonly domains: readonly {
    readonly hostname: string
    readonly portName?: string
    readonly inputIndex: number
    readonly position: number
  }[]
  /** Whether managed hostnames are assigned to this recipe's domain requests. */
  readonly autoDomains: boolean
  readonly managedHostnameFor: (portName: string, index: number, total: number) => string | null
  readonly canonical: (hostname: string) => string
  /** Token values already decided outside this recipe (stack tokens, service hosts). */
  readonly seed: ReadonlyMap<string, string>
  readonly seedTokens: ReadonlyMap<string, CatalogToken>
  /** Resolves a serviceHost token; absent outside stacks. */
  readonly serviceHost?: (token: CatalogToken) => string
  /** Entry names the caller may not override. */
  readonly lockedKeys: ReadonlySet<string>
  /** Stack-level tokens whose generated value is shared across services. */
  readonly sharedTokens: readonly CatalogToken[]
}

/**
 * Materialize one recipe into a create body. Domain tokens are bound to the
 * exact managed or custom hostnames the create route will claim, so URL-like
 * env values agree with the published routes. Token generation happens once
 * per create, so repeated uses of one template variable stay consistent
 * inside the container.
 */
function expandRecipe(
  recipe: CatalogRecipe,
  ctx: RecipeExpansionContext
): Pick<ExpandedCatalogTemplate, 'body' | 'generatedSecrets' | 'managedDomains'> & {
  sharedValueRefs: CatalogSharedValueRef[]
} {
  const requestIndexByPort = new Map(
    recipe.domainRequests.map((request, index) => [request.portName, index] as const)
  )
  const customByRequest = new Map<number, { hostname: string; portName: string }>()
  for (const domain of ctx.domains) {
    const portName = domain.portName ?? recipe.domainRequests[domain.position]?.portName
    const requestIndex = portName === undefined ? undefined : requestIndexByPort.get(portName)
    if (portName === undefined || requestIndex === undefined)
      invalid(
        `domains[${domain.inputIndex}].portName must name one of the template's catalog domain ports`
      )
    if (customByRequest.has(requestIndex))
      invalid(`domains[${domain.inputIndex}] duplicates the custom domain for port '${portName}'`)
    customByRequest.set(requestIndex, {
      hostname: ctx.canonical(domain.hostname),
      portName: portName!,
    })
  }

  const internalDomain = `${ctx.containerName}.internal`
  const domainAssignments = recipe.domainRequests.map((request, index) => {
    const custom = customByRequest.get(index)
    const managed =
      !custom && ctx.autoDomains
        ? ctx.managedHostnameFor(request.portName, index, recipe.domainRequests.length)
        : null
    if (!custom && ctx.autoDomains && !managed)
      throw new OfControlError(
        400,
        'autoDomain requires a configured default domain and a non-reserved name'
      )
    return {
      request,
      hostname: custom?.hostname ?? managed ?? internalDomain,
      managed,
      custom: custom ?? null,
    }
  })
  const primaryDomain = domainAssignments[0]?.hostname ?? internalDomain
  const domainTokenHosts = new Map<string, string>()
  for (const assignment of domainAssignments) {
    for (const token of recipe.tokens.filter((entry) => entry.helper === 'domain')) {
      if (
        assignment.request.requestedHost.includes(token.token) &&
        !domainTokenHosts.has(token.token)
      )
        domainTokenHosts.set(token.token, assignment.hostname)
    }
  }
  const domainValue = (token: CatalogToken) => domainTokenHosts.get(token.token) ?? primaryDomain

  const replacements = new Map<string, string>(ctx.seed)
  const generatedTokens = new Map<string, CatalogToken>(ctx.seedTokens)
  for (const token of recipe.tokens) {
    assertJwtSecretIsGenerated(ctx.templateId, token, generatedTokens)
    replacements.set(
      token.token,
      token.helper === 'serviceHost' && ctx.serviceHost
        ? ctx.serviceHost(token)
        : generateTokenValue(token, replacements, domainValue)
    )
    generatedTokens.set(token.token, token)
  }
  const materialized = scrubInputPlaceholders(
    substituteTokens(
      {
        image: recipe.image,
        ...(recipe.command ? { command: recipe.command } : {}),
        ...(recipe.args ? { args: recipe.args } : {}),
        env: recipe.env,
        secrets: recipe.secrets,
        volumes: recipe.volumes,
        domainRequests: recipe.domainRequests,
      },
      replacements
    ),
    recipe.inputPlaceholders ?? []
  ) as {
    image: string
    command?: string[]
    args?: string[]
    env: { name: string; value: string }[]
    secrets: { name: string; value: string }[]
    volumes: { name: string; mountPath: string; readOnly: boolean; sizeGb: number }[]
    domainRequests: { requestedHost: string; portName: string }[]
  }

  const sharedTokenNames = new Set(ctx.sharedTokens.map((token) => token.token))
  const tokenReferenceClosure = tokenReferenceClosureIndex([...generatedTokens.values()])
  const sharedValueRefs = ctx.sharedTokens.flatMap((shared) => {
    const generated = replacements.get(shared.token)
    if (generated === undefined) return []
    const dependentTokens = [...generatedTokens.keys()].filter(
      (name) => name !== shared.token && tokenReferenceClosure(name).has(shared.token)
    )
    const renderTemplate = (raw: string, preserveTokens: readonly string[] = []) => {
      const preserve = new Set([...sharedTokenNames, ...preserveTokens])
      let out = raw
      for (const [name, replacement] of replacements)
        if (!preserve.has(name)) out = out.replaceAll(name, replacement)
      return out
    }
    const refs: CatalogSharedValueRef[] = []
    const collect = (
      kind: 'env' | 'secret',
      rawEntries: readonly { name: string; value: string }[],
      materializedEntries: readonly { name: string; value: string }[]
    ) => {
      rawEntries.forEach((entry, index) => {
        const direct = entry.value.includes(shared.token)
        const derivedTokens = dependentTokens.filter((name) => entry.value.includes(name))
        if (!direct && derivedTokens.length === 0) return
        const materializedValue = materializedEntries[index]?.value
        if (materializedValue === undefined) return
        if (direct) {
          if (!materializedValue.includes(generated)) return
        } else {
          const derivedReplacement = replacements.get(derivedTokens[0]!)
          if (
            derivedReplacement === undefined ||
            derivedReplacement === '' ||
            !materializedValue.includes(derivedReplacement)
          )
            return
        }
        refs.push({
          token: shared.token,
          kind,
          key: entry.name,
          template: renderTemplate(entry.value, derivedTokens),
        })
      })
    }
    collect('env', recipe.env, materialized.env)
    collect('secret', recipe.secrets, materialized.secrets)
    return refs
  })

  const overrides = ctx.values
  const configurable = new Set([
    ...materialized.env.map((entry) => entry.name),
    ...materialized.secrets.map((entry) => entry.name),
  ])
  const domainBackedSettings = new Set(
    recipe.settings
      .filter((setting) =>
        recipe.tokens.some(
          (token) => token.helper === 'domain' && setting.value.includes(token.token)
        )
      )
      .map((setting) => setting.key)
  )
  const generatedSensitiveSettings = new Set(
    recipe.settings
      .filter((setting) => setting.generated && setting.sensitive)
      .map((setting) => setting.key)
  )
  for (const key of Object.keys(overrides)) {
    if (!configurable.has(key)) invalid(`template value '${key}' does not exist in ${ctx.label}`)
    if (domainBackedSettings.has(key))
      invalid(
        `template value '${key}' follows the selected template domain and cannot be overridden directly`
      )
    if (ctx.lockedKeys.has(key))
      invalid(
        `template value '${key}' in ${ctx.label} is shared with other services of the template and cannot be overridden`
      )
    if (generatedSensitiveSettings.has(key) && overrides[key] === '')
      invalid(`generated secret '${key}' cannot be replaced with an empty value`)
  }
  const applyOverrides = (entries: { name: string; value: string }[]) =>
    entries.map((entry) =>
      Object.hasOwn(overrides, entry.name) ? { ...entry, value: overrides[entry.name]! } : entry
    )
  const env = applyOverrides(materialized.env)
  const secrets = applyOverrides(materialized.secrets)
  for (const setting of recipe.settings) {
    if (setting.inputPlaceholder !== true || setting.required !== true) continue
    const entries = setting.kind === 'secret' ? secrets : env
    if ((entries.find((entry) => entry.name === setting.key)?.value ?? '') === '')
      invalid(`template input '${setting.key}' is required`)
  }

  const volumeOverrides = ctx.volumes
  const knownVolumes = new Set(materialized.volumes.map((volume) => volume.name))
  for (const key of Object.keys(volumeOverrides)) {
    if (!knownVolumes.has(key)) invalid(`template volume '${key}' does not exist in ${ctx.label}`)
  }
  const volumes = materialized.volumes.map((volume) => ({
    ...volume,
    sizeGb: volumeOverrides[volume.name] ?? volume.sizeGb,
  }))

  const domains = domainAssignments
    .filter((assignment) => assignment.custom !== null)
    .map((assignment) => ({
      hostname: assignment.custom!.hostname,
      portName: assignment.custom!.portName,
    }))
  const managedDomains = domainAssignments
    .filter((assignment) => assignment.managed !== null)
    .map((assignment) => ({ hostname: assignment.managed!, portName: assignment.request.portName }))
  assertDistinctHosts(domains, managedDomains)

  const sensitiveTokens = [
    ...ctx.sharedTokens.filter((token) => token.sensitive),
    ...recipe.tokens.filter((token) => token.sensitive),
  ]
  const generatedSecretNames = new Set(
    recipe.secrets
      .filter((entry) => sensitiveTokens.some((token) => entry.value.includes(token.token)))
      .map((entry) => entry.name)
  )
  const overridden = new Set(Object.keys(overrides))
  const generatedSecrets = secrets
    .filter((entry) => generatedSecretNames.has(entry.name) && !overridden.has(entry.name))
    .map((entry) => ({ name: entry.name, value: entry.value }))

  return {
    body: {
      name: ctx.containerName,
      ...(ctx.project ? { project: ctx.project } : {}),
      ...(ctx.environment ? { environment: ctx.environment } : {}),
      image: materialized.image,
      ...(materialized.command ? { command: materialized.command } : {}),
      ...(materialized.args ? { args: materialized.args } : {}),
      ...(env.length ? { env } : {}),
      ...(secrets.length ? { secrets } : {}),
      ports: recipe.ports.map((port) => ({ ...port })),
      instance: ctx.instance ?? recipe.instance,
      replicas: recipe.replicas,
      restartPolicy: recipe.restartPolicy,
      ...(recipe.readonlyRootfs === true ? { readonlyRootfs: true } : {}),
      ...(volumes.length ? { volumes } : {}),
      ...(domains.length ? { domains } : {}),
    },
    generatedSecrets,
    managedDomains,
    sharedValueRefs,
  }
}

function assertDistinctHosts(
  custom: readonly { hostname: string }[],
  managed: readonly { hostname: string }[]
) {
  if (new Set(managed.map((entry) => entry.hostname)).size !== managed.length)
    throw new OfControlError(409, 'Managed template hostnames collide', 'OF_HOSTNAME_CONFLICT')
  const claimedHosts = [...custom, ...managed].map((entry) => entry.hostname)
  if (new Set(claimedHosts).size !== claimedHosts.length)
    invalid('template domains must use distinct hostnames')
}

function catalogTemplateOrThrow(id: string): CatalogTemplate {
  const template = loadCatalog().templates.find((entry) => entry.id === id)
  if (!template)
    throw new OfControlError(404, `Catalog template '${id}' not found`, 'OF_TEMPLATE_NOT_FOUND')
  return template
}

function canonicalizer(options: { canonicalHostname?: (hostname: string) => string }) {
  return (hostname: string) =>
    options.canonicalHostname?.(hostname) ?? hostname.trim().toLowerCase()
}

/**
 * Materialize one compatible single-service recipe into the ordinary create
 * body. Stack templates go through expandCatalogStack instead.
 */
export function expandCatalogTemplate(
  input: CreateFromCatalogTemplateInput,
  options: {
    managedHostnameFor?: (portName: string, index: number, total: number) => string | null
    canonicalHostname?: (hostname: string) => string
  }
): ExpandedCatalogTemplate {
  const catalog = loadCatalog()
  const template = catalogTemplateOrThrow(input.template.id)
  if (template.stack)
    invalid(
      `catalog template '${template.id}' is a multi-service stack and must be expanded as a stack`
    )
  if (template.status !== 'compatible-current' || !template.recipe) {
    const reasons = firstDiagnostics(template, 3)
      .map((entry) => `${entry.code}: ${entry.message}`)
      .join('; ')
    throw new OfControlError(
      422,
      `Catalog template '${template.id}' is ${template.status} and cannot be created by this runtime${reasons ? `: ${reasons}` : ''}`,
      'OF_TEMPLATE_UNSUPPORTED'
    )
  }
  const recipe = template.recipe
  const opts = input.templateInput ?? {}
  if (opts.services) invalid('templateInput.services is only accepted for multi-service templates')
  const requestedDomains = opts.domains ?? []
  if (requestedDomains.length > 0 && opts.autoDomain === true)
    invalid('autoDomain cannot be combined with explicit custom template domains')
  requestedDomains.forEach((domain, inputIndex) => {
    if (domain.service !== undefined)
      invalid(`domains[${inputIndex}].service is only accepted for multi-service templates`)
  })
  const expanded = expandRecipe(recipe, {
    label: template.id,
    templateId: template.id,
    containerName: input.name,
    ...(input.project ? { project: input.project } : {}),
    ...(input.environment ? { environment: input.environment } : {}),
    ...(input.instance ? { instance: input.instance } : {}),
    values: opts.values ?? {},
    volumes: opts.volumes ?? {},
    domains: requestedDomains.map((domain, inputIndex) => ({
      hostname: domain.hostname,
      ...(domain.portName === undefined ? {} : { portName: domain.portName }),
      inputIndex,
      position: inputIndex,
    })),
    autoDomains:
      opts.autoDomain ?? (requestedDomains.length === 0 && recipe.domainRequests.length > 0),
    managedHostnameFor: (portName, index, total) =>
      options.managedHostnameFor?.(portName, index, total) ?? null,
    canonical: canonicalizer(options),
    seed: new Map(),
    seedTokens: new Map(),
    lockedKeys: new Set(),
    sharedTokens: [],
  })
  return {
    body: expanded.body,
    templateId: `catalog:${template.id}`,
    major: catalog.source.revision,
    generatedSecrets: expanded.generatedSecrets,
    managedDomains: expanded.managedDomains,
  }
}

/** Whether the catalog template with this id is a multi-service stack. */
export function isCatalogStack(id: string): boolean {
  return catalogTemplateById(id)?.stack !== undefined
}

/** Container name of one stack service: the primary keeps the requested name. */
export function catalogServiceContainerName(name: string, key: string, primary: boolean): string {
  return primary ? name : `${name}-${key}`
}

/**
 * Env and secret names of one stack service that callers may not override:
 * their value embeds a stack-level token (shared with other services) or a
 * serviceHost token (bound to another container's name). Computed from the
 * template data alone, so the detail API can mark the same keys read-only.
 */
export function lockedCatalogKeys(stack: CatalogStack, serviceKey: string): Set<string> {
  const service = stack.services.find((entry) => entry.key === serviceKey)
  if (!service) throw new Error(`stack has no service ${serviceKey}`)
  const lockingTokens = [
    ...stack.tokens,
    ...service.recipe.tokens.filter((token) => token.helper === 'serviceHost'),
  ].map((token) => token.token)
  const referenceClosure = tokenReferenceClosureIndex([...stack.tokens, ...service.recipe.tokens])
  const derivedTokens = service.recipe.tokens
    .filter((token) => lockingTokens.some((locking) => referenceClosure(token.token).has(locking)))
    .map((token) => token.token)
  const referenceTokens = [...lockingTokens, ...derivedTokens]
  const locked = new Set<string>()
  const recipe = service.recipe
  for (const entry of [...recipe.env, ...recipe.secrets])
    if (referenceTokens.some((token) => entry.value.includes(token))) locked.add(entry.name)
  for (const setting of recipe.settings)
    if (referenceTokens.some((token) => setting.value.includes(token))) locked.add(setting.key)
  return locked
}

/** Dependencies first (the ordering compose deploy uses); ties by service key. */
function orderStackServices(services: readonly CatalogStackService[]): CatalogStackService[] {
  const byKeyOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  // The loader already rejected cycles and unknown dependencies.
  return orderByDependencies(
    [...services].sort((a, b) => byKeyOrder(a.key, b.key)),
    (service) => service.key,
    (service) => [...service.dependsOn].sort(byKeyOrder)
  )
}

/** Default environment of a create without one; matches the projects module. */
const DEFAULT_STACK_ENVIRONMENT = 'production'

/**
 * Materialize every service of a stack template into its own create body.
 *
 * Token scoping: `stack.tokens` are generated once and shared by every
 * service (the shared-password mechanism). Tokens declared in a service's own
 * `recipe.tokens` are scoped to that service: two services that both declare
 * the same token name each generate their own value. serviceHost tokens, at
 * either level, resolve to `<that service's container name>.internal`.
 *
 * Every body carries an explicit project and environment, because the first
 * container created is a dependency whose own name would otherwise become
 * the default project.
 */
export function expandCatalogStack(
  input: CreateFromCatalogTemplateInput,
  options: {
    managedHostnameFor?: (
      containerName: string,
      portName: string,
      index: number,
      total: number
    ) => string | null
    canonicalHostname?: (hostname: string) => string
  }
): ExpandedCatalogStack {
  const catalog = loadCatalog()
  const template = catalogTemplateOrThrow(input.template.id)
  const stack = template.stack
  if (!stack) invalid(`catalog template '${template.id}' is not a multi-service stack`)
  const opts = input.templateInput ?? {}
  if (opts.values)
    invalid('a multi-service template takes values per service under templateInput.services')
  if (opts.volumes)
    invalid('a multi-service template takes volumes per service under templateInput.services')
  const byKey = new Map(stack.services.map((service) => [service.key, service]))
  for (const key of Object.keys(opts.services ?? {}))
    if (!byKey.has(key)) invalid(`templateInput.services.${key} is not a service of ${template.id}`)
  const requestedDomains = opts.domains ?? []
  if (requestedDomains.length > 0 && opts.autoDomain === true)
    invalid('autoDomain cannot be combined with explicit custom template domains')

  const names = new Map<string, string>()
  for (const service of stack.services) {
    const name = catalogServiceContainerName(input.name, service.key, service.primary === true)
    if (!CONTAINER_NAME_RE.test(name))
      invalid(
        `name '${input.name}' gives service '${service.key}' the container name '${name}', which is longer than 63 characters or not a valid DNS label`
      )
    names.set(service.key, name)
  }

  const primaryKey = stack.services.find((service) => service.primary === true)!.key
  const domainsByService = new Map<string, RecipeExpansionContext['domains'][number][]>()
  requestedDomains.forEach((domain, inputIndex) => {
    const key = domain.service ?? primaryKey
    if (!byKey.has(key))
      invalid(`domains[${inputIndex}].service '${key}' is not a service of ${template.id}`)
    const list = domainsByService.get(key) ?? []
    list.push({
      hostname: domain.hostname,
      ...(domain.portName === undefined ? {} : { portName: domain.portName }),
      inputIndex,
      position: list.length,
    })
    domainsByService.set(key, list)
  })

  const serviceHost = (token: CatalogToken) => `${names.get(token.service!)!}.internal`
  const seed = new Map<string, string>()
  const seedTokens = new Map<string, CatalogToken>()
  for (const token of stack.tokens) {
    if (token.helper === 'domain')
      throw new OfControlError(
        422,
        `Catalog template '${template.id}' declares a domain token at stack level; domain tokens belong to a service`,
        'OF_TEMPLATE_UNSUPPORTED'
      )
    assertJwtSecretIsGenerated(template.id, token, seedTokens)
    seed.set(
      token.token,
      token.helper === 'serviceHost'
        ? serviceHost(token)
        : generateTokenValue(token, seed, () => {
            throw new Error('unreachable: stack-level domain tokens are rejected above')
          })
    )
    seedTokens.set(token.token, token)
  }
  const sharedTokens = stack.tokens.filter((token) => token.helper !== 'serviceHost')
  const project = input.project ?? input.name
  const environment = input.environment ?? DEFAULT_STACK_ENVIRONMENT

  const services = orderStackServices(stack.services).map((service): ExpandedCatalogService => {
    const containerName = names.get(service.key)!
    const primary = service.primary === true
    const overrides = opts.services?.[service.key] ?? {}
    const expanded = expandRecipe(service.recipe, {
      label: `${template.id} service '${service.key}'`,
      templateId: template.id,
      containerName,
      project,
      environment,
      ...(primary && input.instance ? { instance: input.instance } : {}),
      values: overrides.values ?? {},
      volumes: overrides.volumes ?? {},
      domains: domainsByService.get(service.key) ?? [],
      autoDomains:
        opts.autoDomain ??
        (requestedDomains.length === 0 && service.recipe.domainRequests.length > 0),
      managedHostnameFor: (portName, index, total) =>
        options.managedHostnameFor?.(containerName, portName, index, total) ?? null,
      canonical: canonicalizer(options),
      seed,
      seedTokens,
      serviceHost,
      lockedKeys: lockedCatalogKeys(stack, service.key),
      sharedTokens,
    })
    return {
      key: service.key,
      primary,
      dependsOn: [...service.dependsOn],
      sharedValueRefs: expanded.sharedValueRefs,
      expanded: {
        body: expanded.body,
        templateId: primary ? `catalog:${template.id}` : `catalog:${template.id}:${service.key}`,
        major: catalog.source.revision,
        generatedSecrets: expanded.generatedSecrets.map((secret) => ({
          service: service.key,
          ...secret,
        })),
        managedDomains: expanded.managedDomains,
      },
    }
  })

  assertDistinctHosts(
    services.flatMap((service) => service.expanded.body.domains ?? []),
    services.flatMap((service) => service.expanded.managedDomains)
  )
  return {
    templateId: `catalog:${template.id}`,
    major: catalog.source.revision,
    services,
    generatedSecrets: services.flatMap((service) =>
      service.expanded.generatedSecrets.map((secret) => ({
        service: service.key,
        name: secret.name,
        value: secret.value,
      }))
    ),
  }
}
