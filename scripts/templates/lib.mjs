// Shared loading and validation for the data-driven container template
// catalog. Every template lives in templates/<id>/template.yaml and is
// validated against templates/schema.json before any artifact is written.
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Ajv } from 'ajv'
import YAML from 'yaml'

const HERE = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(HERE, '..', '..')
export const TEMPLATES_DIR = join(REPO_ROOT, 'templates')
export const SCHEMA_PATH = join(TEMPLATES_DIR, 'schema.json')
export const GENERATED_TS_PATH = join(
  REPO_ROOT,
  'apps',
  'plane',
  'src',
  'containerTemplates.generated.ts'
)
export const GENERATED_CATALOG_PATH = join(TEMPLATES_DIR, 'catalog.json')

const semver = /^([0-9]+)\.([0-9]+)\.([0-9]+)$/

export function compareEngineVersions(a, b) {
  const parse = (value) => {
    const match = semver.exec(String(value).replace(/^v/, ''))
    if (!match) throw new Error(`invalid engine version '${value}' (expected major.minor.patch)`)
    return match.slice(1).map(Number)
  }
  const left = parse(a)
  const right = parse(b)
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1
  }
  return 0
}

export function loadSchema() {
  return JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'))
}

export function readTemplateFiles() {
  return readdirSync(TEMPLATES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ id: entry.name, path: join(TEMPLATES_DIR, entry.name, 'template.yaml') }))
    .filter((entry) => existsSync(entry.path))
    .sort((a, b) => a.id.localeCompare(b.id))
}

export function parseTemplateFile(templatePath) {
  const text = readFileSync(templatePath, 'utf8')
  const parsed = YAML.parse(text)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error(`${templatePath}: template.yaml must be a YAML mapping`)
  return parsed
}

const SAFE_POSTGRES_SSLMODES = new Set(['require', 'verify-ca', 'verify-full'])

function sslmodeAssignments(text) {
  const modes = []
  for (const match of text.matchAll(/(?:^|[?&\s])sslmode=([^&\s"']+)/gi)) modes.push(match[1])
  return modes
}

/**
 * PostgreSQL's libpq default is `prefer`, which silently falls back to
 * plaintext. Every public PostgreSQL connection form therefore has to carry
 * an explicit non-downgrading sslmode; a command may instead indirect through
 * `${publicUrl}`, whose URL form is validated itself.
 */
function validatePostgresPublicConnection(template, outputName, output, form, errors) {
  if (template.engine !== 'postgres') return
  const text = output[form]
  if (!text) return
  const label = `outputs.${outputName}.${form}`
  const modes = sslmodeAssignments(text)
  const invalid = modes.filter((mode) => !SAFE_POSTGRES_SSLMODES.has(mode))
  if (invalid.length > 0) {
    errors.push(
      `${template.id}: ${label} must use sslmode=require, verify-ca or verify-full ` +
        `(found '${invalid[0]}')`
    )
    return
  }
  if (output.kind === 'url' && modes.length !== 1) {
    errors.push(
      `${template.id}: ${label} must carry exactly one sslmode=require, verify-ca or verify-full ` +
        'parameter; without it libpq defaults to the downgradable prefer mode'
    )
  }
  if (output.kind === 'command' && modes.length === 0 && !text.includes('${publicUrl}')) {
    errors.push(
      `${template.id}: ${label} must use \${publicUrl} or carry sslmode=require, verify-ca ` +
        'or verify-full; without it libpq defaults to the downgradable prefer mode'
    )
  }
}

/**
 * A public PostgreSQL form demands TLS from the client, so the server has to
 * offer it: every start command must enable `ssl`. Without it the hint could
 * never connect (and plane hides public forms from containers whose stored
 * command lacks `-c ssl=on`).
 */
function validatePostgresServerTls(template, errors) {
  if (template.engine !== 'postgres') return
  const hasPublicForm = Object.entries(template.outputs).some(
    ([name, output]) =>
      name !== 'environment' &&
      output &&
      typeof output === 'object' &&
      (output.public || output.unverifiedPublic)
  )
  if (!hasPublicForm) return
  const variants = Object.entries(template.command ?? {})
  if (variants.length === 0) {
    errors.push(`${template.id}: public PostgreSQL forms require a command that enables -c ssl=on`)
    return
  }
  for (const [variant, argv] of variants)
    if (!argv.some((part) => part.includes('-c ssl=on')))
      errors.push(
        `${template.id}: command.${variant} must start PostgreSQL with -c ssl=on because ` +
          'public connection forms require TLS'
      )
}

/**
 * Validate every template file with the JSON Schema plus the cross-template
 * invariants that a per-file schema cannot express.
 */
export function loadTemplates({ templatesDir = undefined } = {}) {
  const schema = loadSchema()
  const ajv = new Ajv({ allErrors: true, strict: false, allowUnionTypes: true })
  /** @type {import('ajv').ValidateFunction<any>} */
  const validate = ajv.compile(schema)
  const files = templatesDir
    ? readdirSync(templatesDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => ({ id: entry.name, path: join(templatesDir, entry.name, 'template.yaml') }))
        .filter((entry) => existsSync(entry.path))
        .sort((a, b) => a.id.localeCompare(b.id))
    : readTemplateFiles()

  const templates = []
  const errors = []
  for (const file of files) {
    /** @type {any} */
    let raw
    try {
      raw = parseTemplateFile(file.path)
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
      continue
    }
    if (!validate(raw)) {
      for (const issue of validate.errors ?? [])
        errors.push(`${file.path}: ${issue.instancePath || '/'} ${issue.message}`)
      continue
    }
    if (raw.id !== file.id)
      errors.push(`${file.path}: id '${raw.id}' does not match directory '${file.id}'`)
    templates.push(raw)
  }

  const ids = new Set()
  const orders = new Set()
  for (const template of templates) {
    if (ids.has(template.id)) errors.push(`duplicate template id '${template.id}'`)
    ids.add(template.id)
    if (orders.has(template.order))
      errors.push(`duplicate template order ${template.order} (${template.id})`)
    orders.add(template.order)

    const defaults = template.versions.filter((version) => version.default === true)
    if (defaults.length !== 1)
      errors.push(`${template.id}: exactly one version must be default (found ${defaults.length})`)

    const majors = new Map(template.versions.map((version) => [version.major, version]))
    for (const version of template.versions) {
      if (!version.image.startsWith(`${template.repository}:`))
        errors.push(
          `${template.id} ${version.major}: image '${version.image}' must use repository '${template.repository}'`
        )
      if (version.retired) {
        if (version.default === true)
          errors.push(`${template.id} ${version.major}: a retired version cannot be the default`)
        if (!majors.has(version.retired.replacement))
          errors.push(
            `${template.id} ${version.major}: retirement replacement '${version.retired.replacement}' does not exist`
          )
      }
    }

    for (const version of template.versions) {
      const seen = new Set([version.major])
      let current = version
      while (current.retired) {
        const next = majors.get(current.retired.replacement)
        if (!next) break
        if (seen.has(next.major)) {
          errors.push(`${template.id} ${version.major}: retirement cycle through '${next.major}'`)
          break
        }
        seen.add(next.major)
        current = next
      }
    }

    if (template.inputs.password.env !== template.password.env)
      errors.push(`${template.id}: inputs.password.env must equal password.env`)
    for (const [outputName, output] of Object.entries(template.outputs)) {
      if (!output || typeof output !== 'object' || outputName === 'environment') continue
      for (const form of ['public', 'unverifiedPublic'])
        validatePostgresPublicConnection(template, outputName, output, form, errors)
    }
    validatePostgresServerTls(template, errors)
    for (const [name, target] of Object.entries(template.outputs.environment ?? {})) {
      if (!Object.hasOwn(template.outputs, target))
        errors.push(
          `${template.id}: outputs.environment.${name} references missing output '${target}'`
        )
    }
  }

  if (errors.length) {
    throw Object.assign(new Error(`template validation failed:\n${errors.join('\n')}`), {
      errors,
    })
  }

  return templates.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
}

function typeUnion(templates) {
  return templates.map((template) => `  | '${template.id}'`).join('\n')
}

export function renderGeneratedTs(templates) {
  const ids = templates.map((template) => `  '${template.id}',`).join('\n')
  const data = JSON.stringify(templates, null, 2)
  return `// Generated by scripts/templates/generate.mjs from templates/*/template.yaml.
// Do not edit by hand. Run \`pnpm templates:generate\` after changing a template.

export type GeneratedContainerTemplateId =
${typeUnion(templates)}

export const GENERATED_CONTAINER_TEMPLATE_IDS = [
${ids}
] as const

export const GENERATED_CONTAINER_TEMPLATES = ${data} as const
`
}

export function renderCatalogJson(templates) {
  return `${JSON.stringify({ apiVersion: 'openflare.templates/v1', templates }, null, 2)}\n`
}

export function renderArtifacts(templates) {
  return {
    [GENERATED_TS_PATH]: renderGeneratedTs(templates),
    [GENERATED_CATALOG_PATH]: renderCatalogJson(templates),
  }
}
