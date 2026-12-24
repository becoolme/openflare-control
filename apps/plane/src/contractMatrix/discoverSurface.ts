/* eslint-disable @typescript-eslint/no-explicit-any -- runtime Zod introspection uses v4 internals */
/**
 * Runtime-introspected contract surface snapshot. This intentionally uses the
 * live Hono route table and the exact Zod objects imported by the OpenAPI
 * registry; it is not a static string-anchored approximation.
 */
import { createAdminApp } from '../admin/index.js'
import type { AdminDeps } from '../admin/context.js'
import { managementRoutes } from '../openapi/document.js'
import { contracts } from '../openapi/registry.js'
import { bindingRecordSchema } from '../admin/bindingSchema.js'
import ts from 'typescript'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

interface FieldInfo {
  path: string
  type: string
  optional: boolean
  nullable: boolean
  defaulted: boolean
  constraints?: Record<string, unknown>
  values?: unknown[]
  defaultValue?: unknown
  branches?: FieldInfo[][]
}

function typeOf(schema: any): string {
  return String(schema?.def?.type ?? schema?.type ?? 'unknown')
}

function unwrap(schema: any): {
  schema: any
  optional: boolean
  nullable: boolean
  defaulted: boolean
  defaultValue?: unknown
} {
  let current = schema
  let optional = false
  let nullable = false
  let defaulted = false
  let defaultValue: unknown = undefined
  for (let depth = 0; depth < 12; depth++) {
    const type = typeOf(current)
    if (type === 'optional') {
      optional = true
      current = current.def.innerType
      continue
    }
    if (type === 'nullable') {
      nullable = true
      current = current.def.innerType
      continue
    }
    if (type === 'default' || type === 'prefault') {
      defaulted = true
      optional = true
      defaultValue = current.def.defaultValue
      current = current.def.innerType
      continue
    }
    if (type === 'readonly' || type === 'nonoptional') {
      current = current.def.innerType
      continue
    }
    break
  }
  return { schema: current, optional, nullable, defaulted, defaultValue }
}

function extractConstraints(schema: any): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (schema?.def?.coerce === true) out.coerce = true
  const type = typeOf(schema)
  if (type === 'literal') out.literalValues = schema?.def?.values ?? []
  if (type === 'enum') out.values = Object.values(schema?.def?.entries ?? {})
  for (const check of schema?.def?.checks ?? []) {
    const def = check?._zod?.def ?? check?.def ?? {}
    if (def.check === 'greater_than') {
      out.minimum = def.value
      out.minimumInclusive = def.inclusive !== false
    } else if (def.check === 'less_than') {
      out.maximum = def.value
      out.maximumInclusive = def.inclusive !== false
    } else if (def.check === 'min_length') {
      out.minLength = def.minimum
    } else if (def.check === 'max_length') {
      out.maxLength = def.maximum
    } else if (def.check === 'number_format') {
      out.numberFormat = def.format
      if (def.format === 'safeint' || def.format === 'int') out.integer = true
    } else if (def.check === 'string_format') {
      out.stringFormat = def.format
      if (def.pattern instanceof RegExp) out.pattern = def.pattern.source
    } else if (def.check) {
      const key = `check:${String(def.check)}`
      out[key] = true
    }
  }
  return out
}

function fieldInfo(
  pathValue: string,
  schema: any,
  optional: boolean,
  nullable: boolean,
  defaulted: boolean
): FieldInfo {
  const unwrapped = unwrap(schema)
  const constraints = extractConstraints(unwrapped.schema)
  const row: FieldInfo = {
    path: pathValue,
    type: typeOf(unwrapped.schema),
    optional,
    nullable,
    defaulted,
  }
  if (unwrapped.defaultValue !== undefined) row.defaultValue = unwrapped.defaultValue
  if (Object.keys(constraints).length > 0) row.constraints = constraints
  if (unwrapped.schema?.def?.values) row.values = unwrapped.schema.def.values
  if (unwrapped.schema?.def?.entries) row.values = Object.values(unwrapped.schema.def.entries)
  return row
}

function describeFields(schema: any, prefix = '', out: FieldInfo[] = [], depth = 0): FieldInfo[] {
  if (depth > 8 || !schema) return out
  const unwrapped = unwrap(schema)
  const current = unwrapped.schema
  const type = typeOf(current)
  if (type === 'object') {
    for (const [key, child] of Object.entries(current.shape ?? {})) {
      describeFields(child, prefix ? `${prefix}.${key}` : key, out, depth + 1)
    }
    return out
  }
  if (type === 'array') {
    describeFields(current.def.element, `${prefix}[]`, out, depth + 1)
    if ((current.def.element as any)?.def?.type !== 'object') {
      const element = unwrap(current.def.element)
      const row = fieldInfo(
        `${prefix}[]`,
        current.def.element,
        unwrapped.optional || element.optional,
        unwrapped.nullable || element.nullable,
        unwrapped.defaulted || element.defaulted
      )
      if (unwrapped.defaulted && unwrapped.defaultValue !== undefined)
        row.defaultValue = unwrapped.defaultValue
      out.push(row)
    }
    return out
  }
  if (type === 'record') {
    // Like array elements: a value schema such as `z.enum(...).nullable()`
    // accepts null per key, so its nullability belongs to `<prefix>.*`.
    const value = unwrap(current.def.valueType)
    const row = fieldInfo(
      `${prefix}.*`,
      current.def.valueType,
      unwrapped.optional,
      unwrapped.nullable || value.nullable,
      unwrapped.defaulted
    )
    if (unwrapped.defaulted && unwrapped.defaultValue !== undefined)
      row.defaultValue = unwrapped.defaultValue
    out.push(row)
    return out
  }
  if (type === 'union' || type === 'discriminated_union') {
    const row = fieldInfo(
      prefix || '<root>',
      schema,
      unwrapped.optional,
      unwrapped.nullable,
      unwrapped.defaulted
    )
    if (!prefix)
      row.branches = (current.def.options ?? []).map((option: any) =>
        dedupeFields(describeFields(option, '', [], depth + 1))
      )
    out.push(row)
    return out
  }
  out.push(
    fieldInfo(
      prefix || '<root>',
      schema,
      unwrapped.optional,
      unwrapped.nullable,
      unwrapped.defaulted
    )
  )
  return out
}

function dedupeFields(fields: FieldInfo[]): FieldInfo[] {
  const seen = new Set<string>()
  return fields.filter((field) => {
    const key = JSON.stringify(field)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function sorted<T>(items: T[], key: (item: T) => string): T[] {
  return [...items].sort((a, b) => key(a).localeCompare(key(b)))
}

const admin = createAdminApp({ adminToken: 'surface-discovery-token' } as AdminDeps)
// Extension registration/heartbeat are `/api/internal` by network convention,
// but unlike private cell and runner plumbing they are the versioned contract
// an out-of-process extension implements against. Include exactly that family
// in the resource surface; private internal channels remain out of scope.
const extensionIntegrationRoutes = admin.routes
  .filter(
    (route) =>
      ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(route.method) &&
      route.path.startsWith('/api/internal/extensions/')
  )
  .map((route) => ({ method: route.method, path: route.path }))
const routes = sorted(
  [...managementRoutes(admin), ...extensionIntegrationRoutes].map((route) => ({
    method: route.method,
    path: route.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}'),
  })),
  (route) => `${route.method} ${route.path}`
)

const bindings = sorted(
  (bindingRecordSchema.options as any[]).map((option) => {
    const type = option.shape.type.def.values[0] as string
    return {
      type,
      fields: sorted(
        dedupeFields(describeFields(option)).filter((field) => field.path !== '<root>'),
        (field) => field.path
      ),
    }
  }),
  (binding) => binding.type
)

const operations = sorted(
  Object.entries(contracts).map(([key, contract]) => {
    const normalized = key.replace(/:([A-Za-z0-9_]+)/g, '{$1}')
    return {
      key: normalized,
      typed: true,
      bodyFields: contract.body
        ? sorted(dedupeFields(describeFields(contract.body)), (f) => f.path)
        : [],
      queryFields: contract.query
        ? sorted(dedupeFields(describeFields(contract.query)), (f) => f.path)
        : [],
      responseFields: contract.response
        ? sorted(dedupeFields(describeFields(contract.response)), (f) => f.path)
        : [],
    }
  }),
  (operation) => operation.key
)

function collectObjectFields(
  node: ts.ObjectLiteralExpression,
  prefix = '',
  out = new Set<string>()
) {
  for (const property of node.properties) {
    if (ts.isPropertyAssignment(property)) {
      const name =
        ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)
          ? property.name.text
          : property.name.getText()
      const childPath = prefix ? `${prefix}.${name}` : name
      out.add(childPath)
      if (ts.isObjectLiteralExpression(property.initializer)) {
        collectObjectFields(property.initializer, childPath, out)
      }
    } else if (ts.isShorthandPropertyAssignment(property)) {
      out.add(prefix ? `${prefix}.${property.name.text}` : property.name.text)
    } else if (ts.isSpreadAssignment(property)) {
      out.add(`${prefix ? `${prefix}.` : ''}<spread:${property.expression.getText()}>`)
    }
  }
  return out
}

function discoverMetricResponseFields(): Record<string, string[]> {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const adminDir = path.resolve(here, '../admin')
  const result: Record<string, Set<string>> = {}
  for (const fileName of [
    'stats.ts',
    'teamUsage.ts',
    'metrics.ts',
    'standaloneContainers.ts',
    'services/workflows.ts',
  ]) {
    const file = path.join(adminDir, fileName)
    const text = fs.readFileSync(file, 'utf8')
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const routePositions: { pos: number; key: string }[] = []
    const jsonCalls: { pos: number; object: ts.ObjectLiteralExpression }[] = []
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text
        if (
          ['get', 'post', 'put', 'patch', 'delete'].includes(method) &&
          node.arguments.length > 0
        ) {
          const first = node.arguments[0]
          if (!first) return
          let routeText: string | null = null
          if (ts.isStringLiteral(first)) routeText = first.text
          else if (ts.isTemplateExpression(first) || ts.isNoSubstitutionTemplateLiteral(first)) {
            const raw = first.getText(source).slice(1, -1)
            const base = text.match(/const base = '([^']+)'/)?.[1]
            if (base && raw.startsWith('${base}')) routeText = base + raw.slice('${base}'.length)
          }
          if (routeText) {
            const normalized = routeText.replace(/:([A-Za-z0-9_]+)/g, '{$1}')
            routePositions.push({
              pos: node.getStart(source),
              key: `${method.toUpperCase()} ${normalized}`,
            })
          }
        }
        const jsonObject = node.arguments[0]
        if (method === 'json' && jsonObject && ts.isObjectLiteralExpression(jsonObject)) {
          jsonCalls.push({ pos: node.getStart(source), object: jsonObject })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    routePositions.sort((a, b) => a.pos - b.pos)
    for (const call of jsonCalls) {
      const route = [...routePositions].reverse().find((candidate) => candidate.pos < call.pos)
      if (
        !route ||
        !/\/(stats|instances)(\?|$)|\/usage(\/series)?$|\/metrics(\/alerts|\/host)?$/.test(
          route.key
        )
      )
        continue
      const data = call.object.properties.find(
        (property) =>
          ts.isPropertyAssignment(property) &&
          (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
          property.name.text === 'data' &&
          ts.isObjectLiteralExpression(property.initializer)
      ) as ts.PropertyAssignment | undefined
      if (!data || !ts.isObjectLiteralExpression(data.initializer)) continue
      const fields = collectObjectFields(data.initializer)
      const bucket = (result[route.key] ??= new Set())
      for (const field of fields) bucket.add(field)
    }
  }
  return Object.fromEntries(
    Object.entries(result)
      .map(([key, fields]): [string, string[]] => [key, [...fields].sort()])
      .sort(([a], [b]) => a.localeCompare(b))
  )
}

const metricResponseFields = discoverMetricResponseFields()

const surface = {
  schemaVersion: 1,
  generator: 'apps/plane/src/contractMatrix/discoverSurface.ts',
  routes,
  bindings,
  operations,
  metricResponseFields,
}
process.stdout.write(`${JSON.stringify(surface, null, 2)}\n`)
