import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const source = readFileSync(join(process.cwd(), 'server/main.mjs'), 'utf8')
const proxySource = readFileSync(join(process.cwd(), 'server/proxy.mjs'), 'utf8')
const backupSource = readFileSync(join(process.cwd(), 'server/preUpgradeBackup.mjs'), 'utf8')

describe('console proxy surface', () => {
  it('proxies only the management API, never the cell channel', () => {
    expect(source).toContain("from './proxyPath.mjs'")
    expect(source).not.toContain("'/api/internal/'")
  })

  it('injects the admin token server-side and strips cookies', () => {
    expect(source).toMatch(/createProxy\(\{\s*planeUrl,\s*adminToken,/)
    // Legacy Basic requests say so, letting the plane refuse an admin with
    // a second factor.
    expect(source).toContain("extraHeaders: { [LEGACY_BASIC_HEADER]: 'admin' }")
    expect(proxySource).toContain('authorization = `Bearer ${adminToken}`')
    expect(proxySource).toContain('delete headers.cookie')
  })

  it('compares the master bearer token through the hashed timing-safe matcher', () => {
    expect(source).toContain("from './adminToken.mjs'")
    expect(source).toContain('createBearerTokenMatcher(adminToken)')
    expect(source).toContain('!matchesAdminBearer(authorization)')
    expect(source).not.toContain("authorization !== 'Bearer ' + adminToken")
  })

  it('streams bodies instead of buffering them in memory', () => {
    expect(source).not.toContain('readBody(')
    expect(proxySource).toContain("duplex = 'half'")
  })

  it('serves static files through the stream-error-safe helper', () => {
    // A read error after the stat checks used to be an unhandled `error`
    // event; the helper owns that path (see test/static-files.test.ts).
    expect(source).toContain("from './staticFiles.mjs'")
    expect(source).toContain('createStaticFiles(publicDir)')
  })

  it('proxies update control only through the internal updater with a server-side token', () => {
    expect(source).toContain("from './updatePath.mjs'")
    expect(source).toContain('OPENFLARE_UPDATER_TOKEN')
    expect(source).toContain("unavailableCode: 'UPDATER_UNAVAILABLE'")
    expect(source).toContain('x-openflare-console-request')
    expect(source).not.toContain('/var/run/docker.sock')
  })

  it('snapshots the control plane before forwarding an update start, failing closed', () => {
    expect(source).toContain('runPreUpgradeBackup')
    expect(backupSource).toContain(
      '`${planeUrl}/api/v1/backups/${encodeURIComponent(enqueueResult.id)}`'
    )
    expect(backupSource).toContain("kind: 'pre-upgrade'")
    expect(source).toContain('PRE_UPGRADE_BACKUP_FAILED')
    expect(source).toContain('409')
    // bounded wait — the hook must never hang the console request forever
    expect(backupSource).toContain('8 * 60_000')
    // every request carries a timeout and unread poll bodies are cancelled
    expect(backupSource).toContain('AbortSignal.timeout')
    expect(backupSource).toContain('status.body?.cancel()')
    // only the update-start target triggers the snapshot, not status/check
    expect(source).toContain("update.upstream === '/v1/update'")
  })

  it('enforces installation step-up hooks before snapshotting or updating', () => {
    for (const [upstream, hook] of [
      ['/v1/update', '/api/v1/system/update/start'],
      ['/v1/update-channel', '/api/v1/system/update/channel'],
      ['/v1/edge-mode', '/api/v1/system/update/edge-mode'],
      ['/v1/scale-zero', '/api/v1/system/update/scale-zero'],
      ['/v1/extensions/install', '/api/v1/system/update/extensions/install'],
      ['/v1/extensions/upgrade', '/api/v1/system/update/extensions/upgrade'],
      ['/v1/extensions/remove', '/api/v1/system/update/extensions/remove'],
    ] as const) {
      expect(source).toContain(`'${upstream}': '${hook}'`)
    }
    expect(source).toContain('authorizeUpdateStepUp')
    expect(source).toContain('x-openflare-step-up')
    // The hook runs before the pre-upgrade backup and the updater proxy.
    const serve = source.indexOf('async function serveUpdate')
    expect(
      source.indexOf('authorizeUpdateStepUp(req, res, sessionToken, stepUpPath)', serve)
    ).toBeLessThan(source.indexOf('runPreUpgradeBackup()', serve))
    expect(source).toContain('`Session ${sessionToken}`')
  })
})
