// Upgrade-source guard for installer-written env keys.
//
// scripts/upgrade/env-sources.json records, for every env key the installer
// writes, how an existing install obtains that key when it upgrades to this
// release without operator action. This module checks that record against
// the installer, the production compose files, reconcile and the updater
// release manifest, so a new key cannot ship without an upgrade path and a
// declared path cannot drift from what the code does.
//
// Pure: callers pass file contents in; nothing here touches the filesystem.

export const SOURCES = ['required', 'generated', 'derived', 'default', 'feature', 'installer']

/** Parse a bash array assignment `NAME=( ... )` at column 0. */
export function parseBashArray(text, name) {
  const match = new RegExp(`^${name}=\\(([^)]*)\\)`, 'm').exec(text)
  if (!match) throw new Error(`${name} not found`)
  return match[1].split(/\s+/).filter((token) => token && !token.startsWith('#'))
}

/** Body of a top-level bash function `name() { ... }`. */
function bashFunctionBody(text, name) {
  const start = text.indexOf(`\n${name}() {`)
  if (start === -1) throw new Error(`${name}() not found`)
  const end = text.indexOf('\n}\n', start)
  if (end === -1) throw new Error(`${name}() has no closing brace`)
  return text.slice(start, end)
}

/**
 * Map each key render_env_content writes literally to the `if` conditions
 * that enclose the write. Keys written through `for key in A B C` loops are
 * attributed to the enclosing conditions of the loop.
 */
export function renderedKeyConditions(configSh) {
  const body = bashFunctionBody(configSh, 'render_env_content')
  const stack = []
  /** @type {Map<string, string[][]>} */
  const writes = new Map()
  const record = (key) => {
    const list = writes.get(key) ?? []
    list.push([...stack])
    writes.set(key, list)
  }
  for (const raw of body.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('#')) continue
    if (/^if\s/.test(line)) stack.push(line)
    else if (/^elif\s/.test(line)) stack[stack.length - 1] = line
    else if (line === 'else') stack[stack.length - 1] = `else of ${stack[stack.length - 1]}`
    else if (/^fi\b/.test(line)) stack.pop()
    const write = /^content\+=["']([A-Z][A-Z0-9_]*)=/.exec(line)
    if (write) record(write[1])
    const loop = /^for key in ((?:[A-Z][A-Z0-9_]*\s*)+); do$/.exec(line)
    if (loop) for (const key of loop[1].trim().split(/\s+/)) record(key)
  }
  return writes
}

/** Compose interpolations of `key`, comment lines removed. */
function composeForms(text, key) {
  const live = text
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n')
  const forms = []
  const pattern = new RegExp(`\\$\\{${key}(:-|-|:\\?|\\?|:\\+|\\+|\\})`, 'g')
  for (const match of live.matchAll(pattern)) forms.push(match[1])
  return forms
}

const STRICT_FORMS = new Set([':?', '?', '}'])

function setupIncludesManifestPlanner(setup) {
  return /planGeneratedSecrets\(\s*requirements/.test(setup)
}

/**
 * @param {object} input
 * @param {{keys: Record<string, {source: string, reason: string, enabledBy?: string}>}} input.sources
 * @param {string} input.configSh scripts/install/lib/config.sh
 * @param {{requiredEnv?: Array<{key: string, aliases?: string[], secret?: boolean}>, generatedSecrets?: Array<{key: string}>}} input.manifest
 * @param {string} input.compose docker-compose.all-in-one.yml
 * @param {string[]} input.overlays production compose overlays
 * @param {string} input.reconcile reconcile script and its helpers
 * @param {string} input.fixture scripts/upgrade/fixture.mjs
 * @param {string} input.setup scripts/all-in-one-setup.mjs
 * @returns {string[]} errors
 */
export function evaluateEnvSources(input) {
  const errors = []
  const declared = input.sources.keys ?? {}
  const known = parseBashArray(input.configSh, 'INSTALLER_ENV_KNOWN_KEY_LIST')
  const secrets = parseBashArray(input.configSh, 'INSTALLER_BUILTIN_SECRET_KEY_LIST')
  const installerKeys = new Set([...known, ...secrets])
  const writes = renderedKeyConditions(input.configSh)

  const required = new Map()
  for (const entry of input.manifest.requiredEnv ?? []) {
    required.set(entry.key, entry)
    for (const alias of entry.aliases ?? []) required.set(alias, entry)
  }
  const generated = new Set((input.manifest.generatedSecrets ?? []).map((entry) => entry.key))
  const allCompose = [input.compose, ...input.overlays].join('\n')
  // The setup and fixture consumers may either name a secret literally (the
  // historical pinned lists) or derive every manifest secret programmatically.
  // Their behavioral tests prove the derivation; this guard only has to
  // prevent a quiet return to a separate hand-written key list.
  const setupDerivesGenerated =
    setupIncludesManifestPlanner(input.setup) && input.setup.includes('release-requirements.json')
  const fixtureDerivesSecrets =
    input.fixture.includes('secretEnvKeys') &&
    input.fixture.includes('generatedSecretKeys(manifest)') &&
    input.fixture.includes('requirement?.secret')

  for (const key of installerKeys) {
    if (!declared[key]) {
      errors.push(
        `${key}: the installer writes it but scripts/upgrade/env-sources.json does not say how an existing install gets it on upgrade`
      )
    }
  }
  for (const key of writes.keys()) {
    if (!installerKeys.has(key)) {
      errors.push(
        `${key}: render_env_content writes it but it is missing from INSTALLER_ENV_KNOWN_KEY_LIST`
      )
    }
  }

  for (const [key, entry] of Object.entries(declared)) {
    const where = `${key} (${entry.source})`
    if (!installerKeys.has(key)) {
      errors.push(`${key}: declared in env-sources.json but the installer no longer writes it`)
      continue
    }
    if (!SOURCES.includes(entry.source)) {
      errors.push(`${key}: unknown source ${JSON.stringify(entry.source)}`)
      continue
    }
    if (typeof entry.reason !== 'string' || entry.reason.trim().length < 10) {
      errors.push(`${where}: needs a reason`)
    }
    if (entry.source !== 'feature' && entry.enabledBy !== undefined) {
      errors.push(`${where}: enabledBy is only valid for feature keys`)
    }

    const inRequired = required.has(key)
    const inGenerated = generated.has(key)
    if (entry.source === 'required' && !inRequired) {
      errors.push(`${where}: not in release-requirements.json requiredEnv`)
    }
    if (entry.source !== 'required' && entry.source !== 'generated' && inRequired) {
      errors.push(`${where}: release-requirements.json requires it, so declare it required`)
    }
    if (entry.source === 'generated' && !inGenerated) {
      errors.push(`${where}: not in release-requirements.json generatedSecrets`)
    }
    if (entry.source !== 'generated' && inGenerated) {
      errors.push(`${where}: release-requirements.json generates it, so declare it generated`)
    }

    if (secrets.includes(key)) {
      if (entry.source !== 'required' && entry.source !== 'generated') {
        errors.push(`${where}: installer-generated secrets must be required or generated`)
      }
      if (entry.source === 'required' && !required.get(key)?.secret) {
        errors.push(`${where}: requiredEnv entry must be marked secret`)
      }
      if (!input.fixture.includes(`'${key}'`) && !fixtureDerivesSecrets) {
        errors.push(`${where}: missing from the upgrade fixture secret materialization`)
      }
    }
    if (entry.source === 'generated' && !input.setup.includes(key) && !setupDerivesGenerated) {
      errors.push(`${where}: all-in-one-setup.mjs does not generate it`)
    }

    if (entry.source === 'derived' && !input.reconcile.includes(key)) {
      errors.push(`${where}: reconcile does not mention it, so nothing derives it`)
    }

    if (entry.source === 'default') {
      const strict = composeForms(allCompose, key).filter((form) => STRICT_FORMS.has(form))
      if (strict.length) {
        errors.push(
          `${where}: compose requires a value (\${${key}${strict[0] === '}' ? '}' : strict[0]}), so absent is not a safe default`
        )
      }
    }

    if (entry.source === 'feature') {
      const flag = entry.enabledBy
      if (!flag || !declared[flag]) {
        errors.push(`${where}: enabledBy must name a declared switch key`)
      }
      const strict = composeForms(input.compose, key).filter((form) => STRICT_FORMS.has(form))
      if (strict.length) {
        errors.push(
          `${where}: the base compose file requires it, so installs without the feature break`
        )
      }
      for (const conditions of writes.get(key) ?? []) {
        if (!flag || !conditions.some((condition) => condition.includes(flag))) {
          errors.push(`${where}: render_env_content writes it outside the ${flag} block`)
          break
        }
      }
    }

    if (entry.source === 'installer') {
      if (composeForms(allCompose, key).length) {
        errors.push(`${where}: compose interpolates it, so it is not installer-only`)
      }
      if (input.reconcile.includes(key)) {
        errors.push(`${where}: reconcile reads it, so it is not installer-only`)
      }
    }
  }
  return errors
}
