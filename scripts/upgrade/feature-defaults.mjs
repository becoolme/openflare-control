// Upgrade policy guard for installer feature switches.
//
// scripts/upgrade/feature-defaults.json records, for every feature switch
// whose fresh-install default can differ from what an existing install
// stored, what an upgrade does with it. Today every policy is "keep": an
// upgrade never turns a feature on, and doctor plus the console point the
// operator at the one command that does. This module checks the record
// against the installer, doctor and the console so a release cannot turn a
// feature on for new installs without an explicit, visible upgrade decision.
//
// Pure: callers pass file contents in; nothing here touches the filesystem.

export const POLICIES = ['keep', 'enable']
export const FRESH_DEFAULTS = ['on', 'off']

const FRESH_DEFAULTS_FUNCTION = 'installer_apply_fresh_install_feature_defaults'

/** Body of a top-level bash function `name() { ... }`, or null. */
function bashFunctionBody(text, name) {
  const start = text.indexOf(`\n${name}() {`)
  if (start === -1) return null
  const end = text.indexOf('\n}\n', start)
  if (end === -1) return null
  return text.slice(start, end)
}

/**
 * Switches the installer turns on for a fresh install: every
 * `OPENFLARE_ENABLE_*=` assignment inside the fresh-install defaults
 * function that is not a literal 0.
 * @param {string} argsSh scripts/install/lib/args.sh
 * @returns {Set<string>}
 */
export function freshInstallDefaultSwitches(argsSh) {
  const body = bashFunctionBody(argsSh, FRESH_DEFAULTS_FUNCTION)
  if (body === null) throw new Error(`${FRESH_DEFAULTS_FUNCTION}() not found`)
  const on = new Set()
  for (const match of body.matchAll(/^\s*(OPENFLARE_ENABLE_[A-Z0-9_]+)=(\S+)/gm)) {
    if (match[2] !== '0') on.add(match[1])
  }
  return on
}

/**
 * True when the fresh-install defaults function returns early for an
 * existing install (stored env file) and for --reconfigure, which is what
 * keeps an upgrade from applying the new-install defaults.
 * @param {string} argsSh
 */
export function freshDefaultsSkipExistingInstalls(argsSh) {
  const body = bashFunctionBody(argsSh, FRESH_DEFAULTS_FUNCTION) ?? ''
  const guards = body.split('\n').slice(0, 6).join('\n')
  return (
    /\[\[ ! -e \$\{OPENFLARE_ENV_FILE:-\} \]\] \|\| return 0/.test(guards) &&
    /\[\[ \$\{INSTALLER_RECONFIGURE:-0\} != 1 \]\] \|\| return 0/.test(guards)
  )
}

/** Long options the installer's argument parser accepts. */
export function installerLongOptions(argsSh) {
  const options = new Set()
  for (const match of argsSh.matchAll(/^\s*(--[a-z0-9-]+)\)/gm)) options.add(match[1])
  return options
}

/**
 * @typedef {object} FeaturePolicy
 * @property {string} label
 * @property {string} freshInstall
 * @property {string} upgrade
 * @property {string} [enable]
 * @property {string} [requires]
 * @property {string} [trustMode]
 * @property {string} reason
 */

/**
 * The single `install.sh --reconfigure ...` command that enables every
 * listed switch, with the switches they require added first.
 * @param {Record<string, FeaturePolicy>} features
 * @param {string[]} switches
 */
export function enableCommand(features, switches) {
  const wanted = new Set()
  const add = (key) => {
    const feature = features[key]
    if (!feature || wanted.has(key)) return
    if (feature.requires) add(feature.requires)
    wanted.add(key)
  }
  for (const key of switches) add(key)
  const flags = Object.keys(features)
    .filter((key) => wanted.has(key) && features[key].enable)
    .map((key) => features[key].enable)
  return ['install.sh --reconfigure', ...flags].join(' ')
}

/**
 * Comment marker a converging step (reconcile or the updater) puts next to the
 * code that turns a switch on for existing installs. Reading a switch is not
 * enough for an "enable" policy; writing it is.
 */
export const UPGRADE_ENABLES_MARKER = 'upgrade-enables:'

/**
 * @param {object} input
 * @param {{features?: Record<string, FeaturePolicy>}} input.policies feature-defaults.json
 * @param {{keys?: Record<string, {source: string, enabledBy?: string}>}} input.sources env-sources.json
 * @param {string} input.argsSh scripts/install/lib/args.sh
 * @param {string} input.doctorSh scripts/install/lib/doctor.sh
 * @param {string} input.console concatenated console pages and components
 * @param {string} input.converge reconcile and updater sources, for "enable"
 * @returns {string[]} errors
 */
export function evaluateFeatureDefaults(input) {
  const errors = []
  const features = input.policies.features ?? {}
  const declaredKeys = input.sources.keys ?? {}
  const freshOn = freshInstallDefaultSwitches(input.argsSh)
  const options = installerLongOptions(input.argsSh)

  const switches = new Set(freshOn)
  for (const entry of Object.values(declaredKeys)) {
    if (entry.enabledBy) switches.add(entry.enabledBy)
  }
  for (const key of switches) {
    if (!features[key]) {
      errors.push(
        `${key}: a feature switch without an upgrade policy in scripts/upgrade/feature-defaults.json`
      )
    }
  }

  let anyKeepOn = false
  for (const [key, feature] of Object.entries(features)) {
    if (!declaredKeys[key]) {
      errors.push(`${key}: not an env key the installer writes (env-sources.json)`)
    }
    if (typeof feature.label !== 'string' || !feature.label.trim()) {
      errors.push(`${key}: needs a label`)
    }
    if (typeof feature.reason !== 'string' || feature.reason.trim().length < 10) {
      errors.push(`${key}: needs a reason`)
    }
    if (!FRESH_DEFAULTS.includes(feature.freshInstall)) {
      errors.push(`${key}: freshInstall must be one of ${FRESH_DEFAULTS.join(', ')}`)
      continue
    }
    if (!POLICIES.includes(feature.upgrade)) {
      errors.push(`${key}: upgrade must be one of ${POLICIES.join(', ')}`)
      continue
    }
    const isOn = freshOn.has(key)
    if (feature.freshInstall === 'on' && !isOn) {
      errors.push(
        `${key}: declared on for new installs but ${FRESH_DEFAULTS_FUNCTION} does not turn it on`
      )
    }
    if (feature.freshInstall === 'off' && isOn) {
      errors.push(
        `${key}: ${FRESH_DEFAULTS_FUNCTION} turns it on for new installs; declare freshInstall "on" and decide what upgrades do`
      )
    }
    if (feature.requires && !features[feature.requires]) {
      errors.push(`${key}: requires ${feature.requires}, which has no policy`)
    }

    if (feature.upgrade === 'enable') {
      if (!input.converge.includes(`${UPGRADE_ENABLES_MARKER} ${key}`)) {
        errors.push(
          `${key}: upgrade "enable" needs reconcile or the updater to turn it on, marked with "${UPGRADE_ENABLES_MARKER} ${key}" where it does`
        )
      }
      continue
    }

    if (feature.freshInstall !== 'on') continue
    anyKeepOn = true
    // An install that keeps the feature off must be told how to turn it on.
    if (typeof feature.enable !== 'string' || !/^--[a-z0-9-]+$/.test(feature.enable)) {
      errors.push(`${key}: kept off on upgrade, so it needs the installer option that enables it`)
      continue
    }
    if (!options.has(feature.enable)) {
      errors.push(`${key}: ${feature.enable} is not an installer option`)
    }
    if (!input.doctorSh.includes(key)) {
      errors.push(`${key}: doctor does not report it, so an upgraded install never hears it is off`)
    }
    if (!input.doctorSh.includes(feature.enable)) {
      errors.push(`${key}: doctor does not print ${feature.enable}`)
    }
    if (!input.console.includes(feature.enable)) {
      errors.push(`${key}: the console does not show ${feature.enable}`)
    }
  }

  if (anyKeepOn && !freshDefaultsSkipExistingInstalls(input.argsSh)) {
    errors.push(
      `${FRESH_DEFAULTS_FUNCTION} must return early for an existing env file and for --reconfigure while a feature is "keep", or an upgrade would apply new-install defaults`
    )
  }
  return errors
}
