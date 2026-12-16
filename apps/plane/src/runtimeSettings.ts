import { z } from 'zod'
import type { Pool } from 'pg'
import { OfControlError } from 'openflare-control'
import type { SecretsCipher } from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'

const scalar = z.union([z.string(), z.number(), z.boolean()])
const values = z.record(z.string(), scalar)
type Values = z.infer<typeof values>
const field = z.object({
  key: z.string(),
  label: z.string(),
  kind: z.enum(['number', 'select', 'text', 'password', 'checkbox']),
  min: z.number().optional(),
  max: z.number().optional(),
  step: z.number().optional(),
  options: z.array(z.string()).optional(),
  value: scalar.optional(),
  configured: z.boolean().optional(),
})
export const settingsResponse = z.object({
  groups: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      revision: z.number().int(),
      fields: z.array(field),
    })
  ),
})
export const settingsInput = z.strictObject({
  group: z.string().min(1).max(64),
  revision: z.number().int().nonnegative(),
  changes: values,
})
type Definition = Omit<z.infer<typeof field>, 'key' | 'value' | 'configured'> & {
  schema: z.ZodType<string | number | boolean>
}
export interface SettingsGroup {
  title: string
  fields: Record<string, Definition>
  defaults: Values
  validate?: (next: Values, previous: Values, changes: Values) => void
  apply: (values: Values) => void
}

export const invalidSettings = (message: string) =>
  new OfControlError(400, message, 'OF_INVALID_SETTINGS')
const stale = () =>
  new OfControlError(409, 'Settings changed. Reload before saving.', 'OF_SETTINGS_CONFLICT')

// Bind the group and revision to the encrypted data. Never interpret a
// different group's payload or a stale snapshot as the current policy.
const snapshot = z.strictObject({ group: z.string(), revision: z.int().positive(), values })

function validateGroup(group: SettingsGroup, previous: Values, changes: Values) {
  for (const key of Object.keys(changes)) {
    if (!Object.hasOwn(group.fields, key)) throw invalidSettings('Unknown setting')
  }
  const next: Values = {}
  for (const [key, def] of Object.entries(group.fields)) {
    const parsed = def.schema.safeParse(changes[key] ?? previous[key])
    if (!parsed.success) throw invalidSettings('Invalid value for ' + def.label)
    next[key] = parsed.data
  }
  group.validate?.(next, previous, changes)
  return next
}

/** One row per group. Only registered fields cross the API boundary. */
export class RuntimeSettings {
  private current = new Map<string, { revision: number; values: Values }>()
  constructor(
    private pool: Pool,
    private cipher: SecretsCipher,
    private groups: Record<string, SettingsGroup>
  ) {
    for (const [id, group] of Object.entries(groups))
      this.current.set(id, { revision: 0, values: group.defaults })
  }
  private install(id: string, revision: number, values: Values) {
    const last = this.current.get(id)
    if (!last || last.revision >= revision) return
    this.groups[id]!.apply(values)
    this.current.set(id, { revision, values })
  }
  async refresh() {
    const result = await this.pool.query(
      'select name, revision, payload from plane_runtime_settings'
    )
    let failed = false
    for (const row of result.rows) {
      const state = this.current.get(row.name)
      if (!state || state.revision >= row.revision) continue
      try {
        const saved = snapshot.parse(
          JSON.parse(
            this.cipher.decrypt(
              row.payload,
              secretContexts.runtimeSettingsPayload(String(row.name))
            )
          )
        )
        if (saved.group !== row.name || saved.revision !== row.revision)
          throw invalidSettings('Invalid snapshot')
        const group = this.groups[saved.group]!
        const next = validateGroup(group, group.defaults, saved.values)
        this.install(saved.group, saved.revision, next)
      } catch {
        // ignore: discard raw errors that may include secrets. Report a sanitized failure after refreshing other groups.
        failed = true
      }
    }
    if (failed)
      throw new OfControlError(503, 'Could not load saved settings', 'OF_SETTINGS_UNAVAILABLE')
    return this.view()
  }
  view() {
    return {
      groups: Object.entries(this.groups).map(([id, group]) => {
        const state = this.current.get(id)!
        return {
          id,
          title: group.title,
          revision: state.revision,
          fields: Object.entries(group.fields).map(([key, definition]) => {
            const { schema: _schema, ...meta } = definition
            return {
              key,
              ...meta,
              ...(meta.kind === 'password'
                ? { configured: Boolean(state.values[key]) }
                : { value: state.values[key] }),
            }
          }),
        }
      }),
    }
  }
  async update({ group: id, revision, changes }: z.infer<typeof settingsInput>) {
    const previous = this.current.get(id)
    if (!previous || !Object.keys(changes).length)
      throw invalidSettings('Choose a settings group and at least one field')
    // The GET and PUT may be served by different replicas between refreshes.
    if (previous.revision < revision) await this.refresh()
    if (this.current.get(id)!.revision !== revision) throw stale()
    const group = this.groups[id]!
    const next = validateGroup(group, this.current.get(id)!.values, changes)
    const payload = this.cipher.encrypt(
      JSON.stringify({ group: id, revision: revision + 1, values: next }),
      secretContexts.runtimeSettingsPayload(id)
    )
    const result =
      revision === 0
        ? await this.pool.query(
            'insert into plane_runtime_settings(name,revision,payload) values($1,1,$2) on conflict do nothing',
            [id, payload]
          )
        : await this.pool.query(
            'update plane_runtime_settings set payload=$2,revision=revision+1 where name=$1 and revision=$3',
            [id, payload, revision]
          )
    if (!result.rowCount) throw stale()
    this.install(id, revision + 1, next)
    return this.view()
  }
}
