// Validation and deterministic Compose override rendering for extensions
// installed by the updater. An extension is always rendered with the same
// hard safety envelope: a digest-pinned image, no host ports, no bind
// mounts, no Docker socket, no elevated capabilities, a read-only root
// filesystem and resource limits. Operator input only selects the identity,
// image, scopes and non-reserved environment values.

export const EXTENSIONS_NETWORK = 'extensions'
export const EXTENSION_ID_PATTERN = /^[a-z][a-z0-9-]{0,47}$/
export const EXTENSION_SCOPES_PATTERN = /^\*$|^[a-z0-9][a-z0-9-]*:(?:read|write)$/
export const EXTENSION_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

// Injected by the generated override; operator-supplied env must not
// silently shadow the identity or credential wiring.
const RESERVED_ENV_KEYS = new Set([
  'OPENFLARE_EXTENSION_ID',
  'OPENFLARE_EXTENSION_CREDENTIAL_FILE',
  'PLANE_URL',
])

const REGISTRY_AUTH_KEYS = new Set(['username', 'password', 'server'])
const INSTALL_KEYS = new Set(['id', 'image', 'registryAuth', 'scopes', 'env'])
const UPGRADE_KEYS = new Set(['id', 'image', 'registryAuth'])
const REMOVE_KEYS = new Set(['id', 'purge'])

export class ExtensionInputError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ExtensionInputError'
    this.code = 'EXTENSION_INPUT_INVALID'
  }
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function rejectUnknownKeys(value, allowed, what) {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key))
  if (unknown.length) {
    throw new ExtensionInputError(`${what} has unknown field(s): ${unknown.sort().join(', ')}`)
  }
}

export function validateExtensionId(value) {
  if (typeof value !== 'string' || !EXTENSION_ID_PATTERN.test(value)) {
    throw new ExtensionInputError(
      'id must be a lowercase slug starting with a letter, at most 48 characters of a-z, 0-9 and -'
    )
  }
  if (value.endsWith('-')) {
    throw new ExtensionInputError('id must not end with a hyphen')
  }
  return value
}

/** Extension images must be digest-only references: no mutable tag, no
 *  whitespace that could become extra argv tokens, valid sha256 digest. */
export function validateDigestPinnedImage(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    throw new ExtensionInputError('image must be a digest-pinned image reference')
  }
  if (/\s/.test(value) || !/^[A-Za-z0-9][A-Za-z0-9._\-/:@]*$/.test(value)) {
    throw new ExtensionInputError('image contains characters outside an image reference')
  }
  const at = value.indexOf('@')
  if (at <= 0 || value.indexOf('@', at + 1) !== -1) {
    throw new ExtensionInputError('image must be pinned with exactly one @sha256:<digest> suffix')
  }
  const name = value.slice(0, at)
  const digest = value.slice(at + 1)
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new ExtensionInputError('image digest must be sha256 followed by 64 lowercase hex digits')
  }
  const slash = name.lastIndexOf('/')
  const colon = name.lastIndexOf(':')
  if (colon > slash) {
    throw new ExtensionInputError(
      'image must be digest-only and must not carry a mutable tag; use repo@sha256:<digest>'
    )
  }
  if (
    name.startsWith('/') ||
    name.endsWith('/') ||
    name.includes('//') ||
    name.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new ExtensionInputError('image repository path is malformed')
  }
  return value
}

export function validateExtensionScopes(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) {
    throw new ExtensionInputError('scopes must be a non-empty array of at most 64 scopes')
  }
  const scopes = []
  for (const scope of value) {
    if (typeof scope !== 'string' || !EXTENSION_SCOPES_PATTERN.test(scope)) {
      throw new ExtensionInputError(
        'scopes must be * or <resource>:read / <resource>:write entries'
      )
    }
    if (!scopes.includes(scope)) scopes.push(scope)
  }
  return scopes
}

export function validateExtensionEnv(value) {
  if (value === undefined) return {}
  if (!plainObject(value)) throw new ExtensionInputError('env must be an object of key/value pairs')
  const entries = Object.entries(value)
  if (entries.length > 64) throw new ExtensionInputError('env may contain at most 64 entries')
  const env = {}
  for (const [key, raw] of entries) {
    if (!EXTENSION_ENV_KEY_PATTERN.test(key)) {
      throw new ExtensionInputError(`env key is not a valid environment variable name: ${key}`)
    }
    if (RESERVED_ENV_KEYS.has(key)) {
      throw new ExtensionInputError(`env key is reserved for the updater: ${key}`)
    }
    if (!['string', 'number', 'boolean'].includes(typeof raw)) {
      throw new ExtensionInputError(`env value for ${key} must be a string, number or boolean`)
    }
    const text = String(raw)
    if (text.length > 4096 || text.includes('\0')) {
      throw new ExtensionInputError(`env value for ${key} is too long or contains a NUL byte`)
    }
    env[key] = text
  }
  return env
}

export function validateRegistryAuth(value) {
  if (!plainObject(value)) {
    throw new ExtensionInputError('registryAuth must be an object with username and password')
  }
  rejectUnknownKeys(value, REGISTRY_AUTH_KEYS, 'registryAuth')
  const { username, password, server } = value
  const hasControl = (text) =>
    [...text].some((char) => {
      const code = char.codePointAt(0)
      return code < 0x20 || code === 0x7f
    })
  if (
    typeof username !== 'string' ||
    username.length === 0 ||
    username.length > 256 ||
    hasControl(username)
  ) {
    throw new ExtensionInputError('registryAuth.username must be a non-empty single-line string')
  }
  if (
    typeof password !== 'string' ||
    password.length === 0 ||
    password.length > 4096 ||
    password.includes('\0')
  ) {
    throw new ExtensionInputError('registryAuth.password must be a non-empty string')
  }
  if (
    server !== undefined &&
    (typeof server !== 'string' ||
      server.length === 0 ||
      server.length > 255 ||
      !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(server) ||
      server.includes('..'))
  ) {
    throw new ExtensionInputError('registryAuth.server must be a registry host name')
  }
  return {
    username,
    password,
    ...(server === undefined ? {} : { server }),
  }
}

/** Docker config auth keys identify the registry host. A bare Docker Hub
 *  image uses the legacy v1 index key; an explicit registry host is used as
 *  written (without a scheme). An operator-supplied server wins. */
const DOCKER_HUB_AUTH_KEY = 'https://index.docker.io/v1/'
const DOCKER_HUB_HOSTS = new Set(['docker.io', 'index.docker.io', 'registry-1.docker.io'])

export function registryServerForImage(image) {
  const name = image.slice(0, image.indexOf('@'))
  const parts = name.split('/')
  const first = parts[0]
  // Like the Docker CLI, the first component names a registry only when more
  // components follow and it looks like a host.
  const explicit =
    parts.length > 1 && (first.includes('.') || first.includes(':') || first === 'localhost')
  // Docker Hub credentials live under the legacy index key whichever alias the
  // image reference uses.
  if (!explicit || DOCKER_HUB_HOSTS.has(first)) return DOCKER_HUB_AUTH_KEY
  return first
}

export function normalizeRegistryAuthForImage(auth, image) {
  if (auth === null || auth === undefined) return null
  const validated = validateRegistryAuth(auth)
  return {
    username: validated.username,
    password: validated.password,
    server: validated.server ?? registryServerForImage(image),
  }
}

export function serviceNameForExtension(id) {
  return `ext-${validateExtensionId(id)}`
}

export function normalizeExtensionInstallInput(body) {
  if (!plainObject(body)) throw new ExtensionInputError('request body must be a JSON object')
  rejectUnknownKeys(body, INSTALL_KEYS, 'install input')
  return {
    id: validateExtensionId(body.id),
    image: validateDigestPinnedImage(body.image),
    scopes: validateExtensionScopes(body.scopes),
    env: validateExtensionEnv(body.env),
    ...(body.registryAuth === undefined
      ? {}
      : { registryAuth: validateRegistryAuth(body.registryAuth) }),
  }
}

export function normalizeExtensionUpgradeInput(body) {
  if (!plainObject(body)) throw new ExtensionInputError('request body must be a JSON object')
  rejectUnknownKeys(body, UPGRADE_KEYS, 'upgrade input')
  return {
    id: validateExtensionId(body.id),
    image: validateDigestPinnedImage(body.image),
    ...(body.registryAuth === undefined
      ? {}
      : { registryAuth: validateRegistryAuth(body.registryAuth) }),
  }
}

export function normalizeExtensionRemoveInput(body) {
  if (!plainObject(body)) throw new ExtensionInputError('request body must be a JSON object')
  rejectUnknownKeys(body, REMOVE_KEYS, 'remove input')
  if (body.purge !== undefined && typeof body.purge !== 'boolean') {
    throw new ExtensionInputError('purge must be a boolean')
  }
  return {
    id: validateExtensionId(body.id),
    purge: body.purge === true,
  }
}

/** Quote a value for the generated override. Compose interpolates `${...}`
 *  and `$NAME` from the updater's env file in every value, so a literal `$`
 *  is written as `$$` to keep operator-supplied values from expanding into
 *  stack secrets. */
function yamlScalar(value) {
  return JSON.stringify(String(value).replaceAll('$', '$$$$'))
}

/** Top-level Compose secret name for one extension's credential. It is
 *  per-extension so two overrides loaded together can never resolve one
 *  extension's secret to another's file. */
export function credentialSecretName(id) {
  return `ext_${validateExtensionId(id).replaceAll('-', '_')}_credential`
}

/** Render the Compose override for one extension service. The output is
 *  intentionally self-describing and includes no credential material: the
 *  extension reads its credential from the mounted secret file. The image's
 *  own HEALTHCHECK is left in effect (no override healthcheck block). */
export function renderExtensionOverride({ id, image, env = {}, credentialFile }) {
  const extensionId = validateExtensionId(id)
  const pinnedImage = validateDigestPinnedImage(image)
  const validatedEnv = validateExtensionEnv(env)
  if (typeof credentialFile !== 'string' || !credentialFile.startsWith('/')) {
    throw new ExtensionInputError('credentialFile must be an absolute path')
  }
  const service = serviceNameForExtension(extensionId)
  const secretName = credentialSecretName(extensionId)
  const lines = [
    '# Generated by openflare-updater. Do not edit: changes are overwritten on upgrade.',
    'services:',
    `  ${service}:`,
    `    image: ${yamlScalar(pinnedImage)}`,
    `    container_name: ${yamlScalar(`openflare-${service}`)}`,
    '    restart: unless-stopped',
    '    read_only: true',
    '    cap_drop:',
    '      - ALL',
    '    security_opt:',
    '      - "no-new-privileges:true"',
    '    networks:',
    `      - ${EXTENSIONS_NETWORK}`,
    '    mem_limit: "256m"',
    '    cpus: "1"',
    '    pids_limit: 128',
    '    tmpfs:',
    '      - "/tmp:rw,nosuid,nodev,noexec,size=64m"',
    '    secrets:',
    `      - source: ${secretName}`,
    '        target: extension_credential',
    '    environment:',
    `      OPENFLARE_EXTENSION_ID: ${yamlScalar(extensionId)}`,
    '      OPENFLARE_EXTENSION_CREDENTIAL_FILE: "/run/secrets/extension_credential"',
    '      PLANE_URL: "http://plane:8787"',
  ]
  for (const key of Object.keys(validatedEnv).sort()) {
    lines.push(`      ${key}: ${yamlScalar(validatedEnv[key])}`)
  }
  lines.push(
    'secrets:',
    `  ${secretName}:`,
    `    file: ${yamlScalar(credentialFile)}`,
    'networks:',
    `  ${EXTENSIONS_NETWORK}:`,
    '    internal: true',
    ''
  )
  return `${lines.join('\n')}`
}
