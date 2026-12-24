import { afterEach, describe, expect, it } from 'vitest'
import { translate, useI18n } from '~/composables/useI18n'
import { statusLabel, type StatusKind } from '~/utils/statusLabel'
import { versionActorLabel, versionNameLabel, versionOptionLabel } from '~/utils/versionLabel'

afterEach(() => {
  useI18n().setLocale('en')
})

describe('statusLabel', () => {
  it('maps raw status values to localized labels and tones', () => {
    const cases: [StatusKind, string, string, string][] = [
      ['worker', 'ACTIVE', 'Active', 'ok'],
      ['worker', 'PENDING_TEMPLATE', 'Template pending', 'warn'],
      ['worker', 'FAILED', 'Failed', 'err'],
      ['worker', 'DELETED', 'Deleted', 'muted'],
      ['operation', 'PENDING', 'Pending', 'warn'],
      ['operation', 'DONE', 'Done', 'ok'],
      ['operation', 'FAILED', 'Failed', 'err'],
      ['operation', 'EXPIRED', 'Expired', 'muted'],
      ['operationResource', 'kv', 'KV', 'muted'],
      ['operationResource', 'queue', 'Queues', 'muted'],
      ['assetRouting', 'BINDING_ONLY', 'Binding only', 'muted'],
      ['assetRouting', 'ASSETS_FIRST', 'Assets first', 'muted'],
      ['r2Backend', 'pending', 'Pending', 'warn'],
      ['r2Backend', 'ready', 'Ready', 'ok'],
      ['r2Backend', 'failed', 'Failed', 'err'],
      ['r2Backend', 'detaching', 'Detaching', 'warn'],
      ['app', 'ACTIVE', 'Active', 'ok'],
      ['app', 'running', 'Running', 'ok'],
      ['app', 'BUILDING', 'Building', 'warn'],
      ['app', 'UPLOADING', 'Uploading', 'warn'],
      ['app', 'DONE', 'Done', 'ok'],
      ['app', 'EXPIRED', 'Expired', 'muted'],
      ['app', 'VERIFIED', 'Verified', 'ok'],
      ['app', 'DISABLED', 'Disabled', 'muted'],
      ['app', 'FAILED', 'Failed', 'err'],
      ['app', 'STOPPED', 'Stopped', 'muted'],
      ['notificationKind', 'webhook', 'Webhook', 'muted'],
      ['notificationKind', 'email', 'Email', 'muted'],
      ['notificationDelivery', 'pending', 'Pending', 'warn'],
      ['notificationDelivery', 'delivered', 'Delivered', 'ok'],
      ['notificationDelivery', 'failed', 'Failed', 'err'],
      ['permission', 'r', 'Read', 'muted'],
      ['permission', 'w', 'Write', 'muted'],
      ['permission', 'rw', 'Read/write', 'muted'],
      ['permission', 'none', 'No access', 'muted'],
      ['cell', 'ACTIVE', 'active', 'ok'],
      ['cell', 'DRAINING', 'draining', 'err'],
    ]
    for (const [kind, value, label, tone] of cases)
      expect(statusLabel(kind, value), `${kind}:${value}`).toEqual({ label, tone })
  })

  it('localizes operation kinds and never exposes the raw enum as the label', () => {
    const kinds = [
      'KV_GET',
      'KV_PUT',
      'KV_DELETE',
      'KV_LIST',
      'KV_BULK_PUT',
      'KV_BULK_DELETE',
      'R2_LIST',
      'R2_HEAD',
      'R2_GET',
      'R2_PUT',
      'R2_DELETE',
      'EXECUTE',
      'MIGRATIONS_APPLY',
      'PROMOTE',
      'TIME_TRAVEL',
      'EXPORT',
      'IMPORT',
      'DROP',
      'QUEUE_SEND',
      'QUEUE_PULL',
      'QUEUE_ACK',
      'QUEUE_HTTP_CONFIG',
    ]
    for (const kind of kinds) {
      const en = statusLabel('operationKind', kind)
      const zh = statusLabel('operationKind', kind, (key) => translate('zh-CN', key))
      expect(en.tone).toBe('muted')
      expect(en.label).not.toBe(kind)
      expect(en.label).not.toContain('_')
      expect(zh.label).not.toBe(kind)
      expect(zh.label).not.toContain('_')
      expect(zh.label).not.toBe(en.label)
    }
    expect(
      statusLabel('operationKind', 'KV_BULK_PUT', (key) => translate('zh-CN', key)).label
    ).toBe(translate('zh-CN', 'status.operationKind.KV_BULK_PUT'))
  })

  it('falls back safely for unknown or empty values', () => {
    expect(statusLabel('operationKind', 'FUTURE_KIND')).toEqual({
      label: 'future kind',
      tone: 'muted',
    })
    expect(statusLabel('worker', null)).toEqual({ label: '—', tone: 'muted' })
  })
})

describe('version labels', () => {
  const t = (key: string, params?: Record<string, string | number>) => translate('en', key, params)
  const active = {
    versionId: 'v-2',
    createdAt: '2026-01-02T12:00:00.000Z',
    changeNote: 'Smoke test',
    isActive: true,
    status: 'ACTIVE',
  }
  const old = {
    versionId: 'v-1',
    createdAt: '2026-01-01T12:00:00.000Z',
    isActive: false,
    status: 'SUPERSEDED',
  }

  it('names versions by date, note and active marker, keeping the ID last', () => {
    expect(versionNameLabel(active, t, 'en')).toContain('Smoke test')
    expect(versionNameLabel(active, t, 'en')).toContain(t('versionLabel.active'))
    expect(versionNameLabel(active, t, 'en')).not.toContain('v-2')
    expect(versionOptionLabel(active, t, 'en')).toMatch(/2026.*Smoke test.*Active.* · v-2$/)
    expect(versionOptionLabel(old, t, 'en')).toMatch(/2026.* · v-1$/)
    expect(versionOptionLabel(old, t, 'en')).not.toContain('Active')
  })

  it('resolves actor names before their raw IDs', () => {
    expect(versionActorLabel('member:alice', t)).toEqual({
      name: 'alice',
      id: 'member:alice',
    })
    expect(versionActorLabel('plane-api', t)).toEqual({ name: 'System', id: 'plane-api' })
    expect(versionActorLabel('token:tok-1', t)).toEqual({
      name: 'Worker API token',
      id: 'token:tok-1',
    })
    expect(versionActorLabel('git-job:job-1', t)).toEqual({
      name: 'Git deployment',
      id: 'git-job:job-1',
    })
  })
})
