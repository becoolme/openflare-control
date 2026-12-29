import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'
import { expect, it } from 'vitest'
import { createApp } from './routes.js'
import { createSecretsCipher } from './secretsCipher.js'
import { createPlaneStore } from './store.js'
import { testMetricsStore } from './metrics/testing.js'
import { testLogStore, logStoreConfigFromEnv } from './logstore/index.js'
import { alertConfigFromEnv } from './metrics/alerts.js'
import { retentionFromEnv } from './retention.js'
import { RuntimeSettings, settingsResponse } from './runtimeSettings.js'
import { settingGroups } from './settingGroups.js'
import type { NotificationsConfig } from './notifications/outbox.js'
import { secretContexts } from './secretContexts.js'

it.skipIf(!process.env.DATABASE_URL)(
  'applies settings, protects SMTP secrets and rejects conflicting writes',
  async () => {
    const schema = 'runtime_settings_' + Date.now()
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      options: '-c search_path=' + schema + ',public',
    })
    const secrets = createSecretsCipher('runtime-settings-test-secrets-key-0001')
    const token = 'runtime-settings-test-token'
    await pool.query('create schema ' + schema)
    try {
      await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
      function replica() {
        const logs = testLogStore()
        const sessions = { idleTtlMs: 600000, absoluteTtlMs: 900000 }
        const alerts = { ...alertConfigFromEnv({}), certExpiryWarnDays: 7 }
        const retention = retentionFromEnv({})
        const notifications: NotificationsConfig = { smtp: null }
        const runtimeSettings = new RuntimeSettings(
          pool,
          secrets,
          settingGroups({
            metrics: testMetricsStore(),
            logDefaults: logStoreConfigFromEnv({}),
            logs,
            sessions,
            alerts,
            retention,
            notifications,
          })
        )
        return { runtimeSettings, sessions, alerts, retention, notifications, logs }
      }
      const a = replica(),
        b = replica()
      const app = createApp({
        pool,
        secrets,
        adminToken: token,
        store: createPlaneStore(pool),
        metrics: testMetricsStore(),
        bundleStore: {
          async put() {
            throw Error()
          },
          async get() {
            return null
          },
        },
        runtimeSettings: a.runtimeSettings,
      })
      const path = '/api/v1/system/settings'
      const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
      const save = (group: string, changes: Record<string, unknown>, revision = 0) =>
        app.request(path, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ group, changes, revision }),
        })
      expect((await app.request(path)).status).toBe(401)
      expect((await save('privacy', { adminToken: 'oops' })).status).toBe(400)
      expect((await save('sessions', { idle: 1 })).status).toBe(400)
      expect((await save('sessions', { idle: 3600 })).status).toBe(200)
      expect(a.sessions.idleTtlMs).toBe(3600000)
      await expect(
        b.runtimeSettings.update({ group: 'sessions', revision: 0, changes: { idle: 900 } })
      ).rejects.toThrow(/Reload/)
      await b.runtimeSettings.update({
        group: 'sessions',
        revision: 1,
        changes: { absolute: 7200 },
      })
      expect(b.sessions).toEqual({ idleTtlMs: 3600000, absoluteTtlMs: 7200000 })
      expect((await save('privacy', { requestBodyMode: 'off' })).status).toBe(200)
      expect((await save('retention', { logRetentionDays: 2 })).status).toBe(200)
      expect(a.logs.observabilitySettings()).toEqual({ requestBody: 'off', logRetentionDays: 2 })
      expect(a.retention.logRetentionDays).toBe(2)
      expect((await save('metrics', { worker_rawHours: 24 })).status).toBe(200)
      expect(testMetricsStore().bucketHandle('worker').opts.retention.rawHours).toBe(24)
      expect((await save('alerts', { diskRatio: 0.7 })).status).toBe(200)
      expect(a.alerts.diskRatio).toBe(0.7)
      const pass = 'smtp-test-redaction-marker'
      const written = await save('smtp', {
        enabled: true,
        host: 'mail.example.org',
        user: 'operator',
        from: 'alerts@example.org',
        pass,
      })
      expect(written.status).toBe(200)
      expect(await written.text()).not.toContain(pass)
      expect((await save('smtp', { host: 'different.example.org' }, 1)).status).toBe(400)
      expect((await save('smtp', { from: 'other@example.org' }, 1)).status).toBe(200)
      const result = await app.request(path, { headers })
      const view = settingsResponse.parse((await result.json()).data)
      expect(JSON.stringify(view)).not.toContain(pass)
      expect(
        view.groups.find((g) => g.id === 'smtp')?.fields.find((f) => f.key === 'pass')
      ).toMatchObject({ configured: true })
      await b.runtimeSettings.refresh()
      expect(b.notifications.smtp).toMatchObject({ pass })
      expect(b.sessions.idleTtlMs).toBe(3600000)
      expect(b.logs.observabilitySettings().requestBody).toBe('off')
      expect(
        JSON.stringify((await pool.query('select * from plane_runtime_settings')).rows)
      ).not.toContain(pass)
      const audit = await pool.query(
        "select * from plane_audit_events where action='system.settings.update'"
      )
      expect(audit.rowCount).toBeGreaterThan(0)
      expect(JSON.stringify(audit.rows)).not.toContain(pass)
      const restarted = replica()
      await restarted.runtimeSettings.refresh()
      expect(restarted.notifications.smtp).toMatchObject({ pass })
      expect(restarted.sessions.absoluteTtlMs).toBe(7200000)

      const apiToken = 'cf-email-token-redaction-marker'
      const accountId = 'f'.repeat(32)
      expect((await save('smtp', { provider: 'cloudflare' }, 2)).status).toBe(400)
      expect(
        (await save('smtp', { provider: 'cloudflare', accountId: 'nope', apiToken }, 2)).status
      ).toBe(400)
      const switched = await save(
        'smtp',
        { provider: 'cloudflare', accountId, apiToken, from: 'OpenFlare <alerts@example.org>' },
        2
      )
      expect(switched.status).toBe(200)
      expect(await switched.text()).not.toContain(apiToken)
      // A new account needs its own token.
      expect((await save('smtp', { accountId: 'e'.repeat(32) }, 3)).status).toBe(400)
      await b.runtimeSettings.refresh()
      expect(b.notifications.smtp).toEqual({
        provider: 'cloudflare',
        accountId,
        apiToken,
        from: 'OpenFlare <alerts@example.org>',
      })
      expect(
        JSON.stringify((await pool.query('select * from plane_runtime_settings')).rows)
      ).not.toContain(apiToken)
      const cfView = settingsResponse.parse(
        (await (await app.request(path, { headers })).json()).data
      )
      expect(JSON.stringify(cfView)).not.toContain(apiToken)
      expect(
        cfView.groups.find((g) => g.id === 'smtp')?.fields.find((f) => f.key === 'apiToken')
      ).toMatchObject({ configured: true })

      const mint = async (scopes: string[]) => {
        const created = await app.request('/api/v1/api-keys', {
          method: 'POST',
          headers,
          body: JSON.stringify({ label: `settings-${scopes.join('-')}`, scopes }),
        })
        expect(created.status).toBe(201)
        const { token } = (await created.json()).data.key
        return { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
      }
      const systemRead = await mint(['system:read'])
      const systemWrite = await mint(['system:write'])
      const otherKey = await mint(['teams:read'])
      expect((await app.request(path, { headers: otherKey })).status).toBe(403)
      expect(
        (
          await app.request(path, {
            method: 'PUT',
            headers: otherKey,
            body: JSON.stringify({ group: 'alerts', revision: 1, changes: { diskRatio: 0.8 } }),
          })
        ).status
      ).toBe(403)
      expect((await app.request(path, { headers: systemRead })).status).toBe(200)
      // Write does not imply read, and a read key cannot mutate settings.
      expect((await app.request(path, { headers: systemWrite })).status).toBe(403)
      expect(
        (
          await app.request(path, {
            method: 'PUT',
            headers: systemRead,
            body: JSON.stringify({ group: 'alerts', revision: 1, changes: { diskRatio: 0.8 } }),
          })
        ).status
      ).toBe(403)
      const scopedSave = await app.request(path, {
        method: 'PUT',
        headers: systemWrite,
        body: JSON.stringify({ group: 'alerts', revision: 1, changes: { diskRatio: 0.8 } }),
      })
      expect(scopedSave.status).toBe(200)
      expect(a.alerts.diskRatio).toBe(0.8)

      const bad = secrets.encrypt(
        JSON.stringify({ group: 'sessions', revision: 3, values: { idle: 1, absolute: 7200 } }),
        secretContexts.runtimeSettingsPayload('sessions')
      )
      await pool.query(
        "update plane_runtime_settings set revision=3,payload=$1 where name='sessions'",
        [bad]
      )
      await a.runtimeSettings.update({
        group: 'privacy',
        revision: 1,
        changes: { clientIpMode: 'off', requestBodyMode: 'allow' },
      })
      await expect(restarted.runtimeSettings.refresh()).rejects.toThrow(
        'Could not load saved settings'
      )
      expect(restarted.sessions.idleTtlMs).toBe(3600000)
      expect(restarted.logs.observabilitySettings().requestBody).toBe('allow')
    } finally {
      await pool.query('drop schema ' + schema + ' cascade')
      await pool.end()
    }
  },
  90000
)
