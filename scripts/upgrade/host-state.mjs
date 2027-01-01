// Host-state census check (#2283): every host path docker compose needs but
// never creates must say how an existing install obtains it on upgrade. The
// declarations live in scripts/upgrade/host-state.json; this module compares
// them with compose, the updater manifest, env-sources.json, reconcile and the
// installer doctor. scripts/test/upgrade-host-state.test.mjs runs it in CI.
import { parse } from 'yaml'

export const HOST_SOURCES = ['required', 'reconcile', 'feature']
const ENTRY_FIELDS = {
  required: ['type', 'source', 'manifest', 'reason'],
  reconcile: ['type', 'source', 'reason'],
  feature: ['type', 'source', 'enabledBy', 'reason'],
}
const TYPES = new Set(['file', 'directory'])
const VARIABLE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?])([^}]*))?\}/g
const CONFIG_ROOT = '${OPENFLARE_CONFIG_ROOT}'

/** `${VAR:-default}` -> `${VAR}`, the form host-state.json keys use. */
export function normalizeComposePath(text) {
  return String(text).replace(VARIABLE, (_match, name) => `\${${name}}`)
}

/** The compose `${VAR:-default}` default when the whole path is one variable. */
function soleVariableDefault(text) {
  const match = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}$/.exec(String(text))
  return match ? { name: match[1], fallback: match[2] ?? null } : null
}

/**
 * Host paths compose mounts without creating them: long-form bind mounts with
 * `create_host_path: false`, and `file:` secrets. Short-form binds are left
 * out because docker creates a missing source for them.
 * @param {string} composeText
 * @returns {Map<string, {kinds: Set<string>, raw: Set<string>, users: Set<string>}>}
 */
export function composeHostPaths(composeText) {
  const doc = parse(composeText, { logLevel: 'silent' }) ?? {}
  const paths = new Map()
  const add = (raw, kind, user) => {
    const key = normalizeComposePath(raw)
    const entry = paths.get(key) ?? { kinds: new Set(), raw: new Set(), users: new Set() }
    entry.kinds.add(kind)
    entry.raw.add(String(raw))
    entry.users.add(user)
    paths.set(key, entry)
  }
  for (const [service, definition] of Object.entries(doc.services ?? {})) {
    for (const volume of definition?.volumes ?? []) {
      if (
        volume &&
        typeof volume === 'object' &&
        volume.type === 'bind' &&
        volume.bind?.create_host_path === false
      ) {
        add(volume.source, 'bind', `service ${service}`)
      }
    }
  }
  for (const [name, definition] of Object.entries(doc.secrets ?? {})) {
    if (definition && typeof definition.file === 'string')
      add(definition.file, 'secret', `secret ${name}`)
  }
  return paths
}

/** A manifest requiredFiles path, keyed the way host-state.json keys paths. */
export function manifestHostPath(path) {
  return String(path).startsWith('${') || String(path).startsWith('/')
    ? String(path)
    : `${CONFIG_ROOT}/${path}`
}

/** How the installer doctor names a path: config-root relative, else the variable. */
export function doctorLabel(path) {
  if (path.startsWith(`${CONFIG_ROOT}/`)) return path.slice(CONFIG_ROOT.length + 1)
  const sole = soleVariableDefault(path)
  return sole ? sole.name : path
}

/**
 * @param {object} input
 * @param {any} input.census parsed scripts/upgrade/host-state.json
 * @param {string} input.compose docker-compose.all-in-one.yml
 * @param {any} input.manifest parsed apps/updater/release-requirements.json
 * @param {any} input.envSources parsed scripts/upgrade/env-sources.json
 * @param {readonly string[]} input.reconciled RECONCILED_HOST_PATHS
 * @param {string} input.doctor scripts/install/lib/doctor.sh
 * @param {(path: string) => boolean} input.checkoutFileExists repo-relative file probe
 * @returns {string[]} errors, empty when consistent
 */
export function evaluateHostState(input) {
  const errors = []
  const { census } = input
  if (census?.schemaVersion !== 1) errors.push('host-state.json: schemaVersion must be 1')
  const declaredSources = Object.keys(census?.sources ?? {})
  if (declaredSources.join() !== HOST_SOURCES.join()) {
    errors.push(`host-state.json: sources must be exactly ${HOST_SOURCES.join(', ')}`)
  }
  const declared = census?.paths ?? {}
  const composePaths = composeHostPaths(input.compose)
  const manifestPaths = new Map(
    (input.manifest?.requiredFiles ?? []).map((entry) => [entry.path, entry])
  )
  const reconciled = new Set(input.reconciled)

  for (const [path, entry] of composePaths) {
    if (!Object.hasOwn(declared, path)) {
      errors.push(
        `${path} (${[...entry.users].join(', ')}): compose mounts it without creating it, but host-state.json does not say how an upgraded install gets it`
      )
    }
  }

  for (const [path, spec] of Object.entries(declared)) {
    const where = `host-state.json ${path}`
    const usage = composePaths.get(path)
    if (!usage) {
      errors.push(`${where}: compose no longer mounts it without creating it; remove the entry`)
    }
    if (!HOST_SOURCES.includes(spec?.source)) {
      errors.push(`${where}: unknown source ${JSON.stringify(spec?.source)}`)
      continue
    }
    const allowed = ENTRY_FIELDS[spec.source]
    for (const field of Object.keys(spec)) {
      if (!allowed.includes(field))
        errors.push(`${where}: field ${field} is not valid for ${spec.source}`)
    }
    for (const field of allowed) {
      if (typeof spec[field] !== 'string' || spec[field].trim() === '') {
        errors.push(`${where}: ${field} is required`)
      }
    }
    if (!TYPES.has(spec.type)) errors.push(`${where}: type must be file or directory`)
    if (usage?.kinds.has('secret') && spec.type !== 'file') {
      errors.push(`${where}: compose reads it as a secret file, so type must be file`)
    }

    // A compose default that points into the release checkout must ship with it.
    for (const raw of usage?.raw ?? []) {
      const fallback = soleVariableDefault(raw)?.fallback
      if (fallback?.startsWith('./') && !input.checkoutFileExists(fallback.slice(2))) {
        errors.push(
          `${where}: compose falls back to ${fallback}, which the release checkout does not ship`
        )
      }
    }

    if (spec.source === 'required') {
      const manifestEntry = manifestPaths.get(spec.manifest)
      if (!manifestEntry) {
        errors.push(
          `${where}: manifest ${spec.manifest} is not in release-requirements.json requiredFiles`
        )
      } else if ((manifestEntry.type ?? 'file') !== spec.type) {
        errors.push(
          `${where}: type ${spec.type} disagrees with the manifest's ${manifestEntry.type ?? 'file'}`
        )
      }
      if (manifestPaths.has(spec.manifest) && manifestHostPath(spec.manifest) !== path) {
        const sole = soleVariableDefault(path)
        const envEntry = sole ? input.envSources?.keys?.[sole.name] : undefined
        if (!envEntry || envEntry.source !== 'required') {
          errors.push(
            `${where}: names manifest ${spec.manifest} for a different path, so ${sole?.name ?? path} must itself be a required env key`
          )
        }
      }
    }

    if (spec.source === 'reconcile' && !reconciled.has(path)) {
      errors.push(`${where}: source reconcile, but RECONCILED_HOST_PATHS does not list it`)
    }

    if (spec.source === 'feature') {
      const sole = soleVariableDefault(path)
      const envEntry = sole ? input.envSources?.keys?.[sole.name] : undefined
      if (!sole) {
        errors.push(`${where}: a feature path must be exactly one \${VAR} the installer writes`)
      } else if (envEntry?.source !== 'feature' || envEntry.enabledBy !== spec.enabledBy) {
        errors.push(
          `${where}: env-sources.json must declare ${sole.name} as a feature key enabled by ${spec.enabledBy}`
        )
      }
      const placeholders = [...(usage?.raw ?? [])].map((raw) => soleVariableDefault(raw)?.fallback)
      if (usage && !placeholders.every((fallback) => fallback?.startsWith('./'))) {
        errors.push(
          `${where}: compose must fall back to a placeholder in the release checkout for installs without ${spec.enabledBy}`
        )
      }
    }

    if (spec.source !== 'feature') {
      const label = doctorLabel(path)
      if (!input.doctor.includes(`|${spec.source}|${label}|`)) {
        errors.push(
          `${where}: install.sh --doctor does not check it (expected a "${spec.type === 'directory' ? 'dir' : 'file'}|${spec.source}|${label}|" entry in doctor_check_host_state)`
        )
      }
    }
  }

  for (const path of reconciled) {
    if (declared[path]?.source !== 'reconcile') {
      errors.push(
        `RECONCILED_HOST_PATHS ${path}: host-state.json must declare it with source reconcile`
      )
    }
  }
  return errors
}
