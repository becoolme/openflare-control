// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { BROWSER_RUN_SUPPORT_NOTES } from '../../plane/src/admin/browserRun'
import { QUEUE_STATS_NOTES } from '../../plane/src/admin/stats'
import { GENERATED_CONTAINER_TEMPLATES } from '../../plane/src/containerTemplates.generated'
import { bucketDefaults } from '../../plane/src/metrics/config'
import { NOTIFICATION_EVENTS } from '../../plane/src/notifications/events'
import { settingGroups } from '../../plane/src/settingGroups'
import { STEP_UP_ACTIONS } from '../../plane/src/stepUp/catalog'
import { en } from '../app/locales/en'
import { zhCN } from '../app/locales/zh-CN'
import { zhTW } from '../app/locales/zh-TW'
import {
  browserRunSupportNote,
  containerTemplateDescription,
  notificationEventDescription,
  queueStatsNote,
  settingFieldLabel,
  settingFieldUnit,
  settingGroupTitle,
  settingOptionLabel,
  stepUpActionLabel,
} from '../app/utils/serverCopy'

// The plane sends these labels in English and scripts/check-console-i18n.mjs
// cannot see them, so this test walks the plane's real definitions instead.
const buckets = bucketDefaults({})
const groups = settingGroups({
  metrics: {
    bucketNames: () => Object.keys(buckets),
    bucketHandle: (name: keyof typeof buckets) => ({ opts: buckets[name] }),
  },
  logs: {},
  logDefaults: {},
  retention: {},
  alerts: {},
  sessions: {},
  notifications: {},
} as unknown as Parameters<typeof settingGroups>[0])

const catalogs: [string, Record<string, string>][] = [
  ['en', en],
  ['zh-CN', zhCN],
  ['zh-TW', zhTW],
]

type Translate = (key: string) => string
interface Copy {
  where: string
  server: string
  resolve: (t: Translate) => string
}

const labels: Copy[] = []
const values: Copy[] = []
for (const [id, group] of Object.entries(groups)) {
  labels.push({
    where: id,
    server: group.title,
    resolve: (t) => settingGroupTitle(t, { id, title: group.title }),
  })
  for (const [key, { label, options }] of Object.entries(group.fields)) {
    const where = `${id}.${key}`
    const unit = /\(([^()]+)\)$/.exec(label)?.[1]
    labels.push({
      where,
      server: label.replace(/\s*\([^()]+\)$/, ''),
      resolve: (t) => settingFieldLabel(t, id, { key, label }),
    })
    // `0–1` is a numeric domain, not a word.
    if (unit && unit !== '0–1')
      values.push({
        where: `${where} unit`,
        server: unit,
        resolve: (t) => settingFieldUnit(t, { label }),
      })
    for (const option of options ?? [])
      values.push({
        where: `${where} option`,
        server: option,
        resolve: (t) => settingOptionLabel(t, option),
      })
  }
}
for (const [type, { description }] of Object.entries(NOTIFICATION_EVENTS))
  labels.push({
    where: type,
    server: description,
    resolve: (t) => notificationEventDescription(t, { type, description }),
  })

for (const { id, label } of STEP_UP_ACTIONS)
  labels.push({ where: id, server: label, resolve: (t) => stepUpActionLabel(t, { id, label }) })
for (const [noteCode, note] of Object.entries(BROWSER_RUN_SUPPORT_NOTES))
  labels.push({
    where: `browserRun ${noteCode}`,
    server: note,
    resolve: (t) => browserRunSupportNote(t, { noteCode, note }),
  })
for (const { id, description } of GENERATED_CONTAINER_TEMPLATES)
  labels.push({
    where: `template ${id}`,
    server: description,
    resolve: (t) => containerTemplateDescription(t, { id, description }),
  })
for (const [noteCode, note] of Object.entries(QUEUE_STATS_NOTES))
  labels.push({
    where: `queue stats ${noteCode}`,
    server: note,
    resolve: (t) => queueStatsNote(t, { noteCode, note }),
  })

/** Copy whose lookup missed at least one key, so the user would see server English. */
function untranslated(catalog: Record<string, string>): string[] {
  return [...labels, ...values].flatMap(({ where, resolve }) => {
    const missing: string[] = []
    resolve((key) => {
      if (key in catalog) return catalog[key]!
      missing.push(key)
      return key
    })
    return missing.map((key) => `${where}: ${key}`)
  })
}

describe('copy supplied by the plane', () => {
  it('walks every settings group, notification event, step-up action and plane note', () => {
    expect(Object.keys(groups).sort()).toEqual([
      'alerts',
      'metrics',
      'privacy',
      'retention',
      'sessions',
      'smtp',
    ])
    expect(STEP_UP_ACTIONS.length).toBeGreaterThan(200)
    expect(labels.length).toBeGreaterThan(70 + STEP_UP_ACTIONS.length)
    expect(values.length).toBeGreaterThan(30)
  })

  it.each(catalogs)('is fully translated in %s', (_locale, catalog) => {
    expect(untranslated(catalog)).toEqual([])
  })

  it('keeps the English catalog in step with the plane wording', () => {
    const t: Translate = (key) => (en as Record<string, string>)[key] ?? key
    const drifted = [...labels, ...values]
      .filter(({ server, resolve }) => resolve(t).toLowerCase() !== server.toLowerCase())
      .map(({ where, server, resolve }) => `${where}: ${resolve(t)} != ${server}`)
    expect(drifted).toEqual([])
  })

  it('falls back to the server text for ids the console does not know', () => {
    const t: Translate = (key) => (zhCN as Record<string, string>)[key] ?? key
    expect(settingGroupTitle(t, { id: 'future', title: 'Future group' })).toBe('Future group')
    expect(settingFieldLabel(t, 'smtp', { key: 'future', label: 'Future (weeks)' })).toBe('Future')
    expect(
      settingFieldLabel(t, 'metrics', { key: 'gpu_rawHours', label: 'gpu · raw (hours)' })
    ).toBe('gpu · raw')
    expect(settingFieldUnit(t, { label: 'Future (weeks)' })).toBe('weeks')
    expect(settingOptionLabel(t, 'future')).toBe('future')
    expect(
      notificationEventDescription(t, { type: 'future.event', description: 'Future event.' })
    ).toBe('Future event.')
    expect(stepUpActionLabel(t, { id: 'future.action', label: 'Future action' })).toBe(
      'Future action'
    )
    expect(browserRunSupportNote(t, { noteCode: 'future', note: 'Future note.' })).toBe(
      'Future note.'
    )
    expect(browserRunSupportNote(t, { note: 'Older plane note.' })).toBe('Older plane note.')
    expect(containerTemplateDescription(t, { id: 'future', description: 'Future db.' })).toBe(
      'Future db.'
    )
    expect(queueStatsNote(t, { noteCode: 'future', note: 'Future note.' })).toBe('Future note.')
    expect(queueStatsNote(t, { note: 'Older plane note.' })).toBe('Older plane note.')
  })
})
