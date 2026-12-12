import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const source = readFileSync(join(process.cwd(), 'server/main.mjs'), 'utf8')
const proxySource = readFileSync(join(process.cwd(), 'server/proxy.mjs'), 'utf8')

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
    expect(source).toContain('`${planeUrl}/api/v1/backups/${encodeURIComponent(data.id)}`')
    expect(source).toContain("kind: 'pre-upgrade'")
    expect(source).toContain('PRE_UPGRADE_BACKUP_FAILED')
    expect(source).toContain('409')
    // bounded wait — the hook must never hang the console request forever
    expect(source).toContain('8 * 60_000')
    // only the update-start target triggers the snapshot, not status/check
    expect(source).toContain("update.upstream === '/v1/update'")
  })

  it('enforces the installation.update.start step-up hook before snapshotting or updating', () => {
    expect(source).toContain("UPDATE_START_STEP_UP_PATH = '/api/v1/system/update/start'")
    expect(source).toContain('authorizeUpdateStart')
    expect(source).toContain('x-openflare-step-up')
    // The hook runs before the pre-upgrade backup and the updater proxy.
    expect(source.indexOf('authorizeUpdateStart(req, res, sessionToken)')).toBeLessThan(
      source.indexOf('runPreUpgradeBackup()', source.indexOf('async function serveUpdate'))
    )
    expect(source).toContain('`Session ${sessionToken}`')
  })
})
