import { afterEach, describe, expect, it, vi } from 'vitest'
import { linkSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BUILD_REGISTRY_TLS_MARKER,
  buildRegistryTlsHostnameFromEnv,
  exportBuildRegistryTls,
} from './buildRegistryTlsExport.js'
import { parseAcmeJson, planAcmeImport } from './acmeImport.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'build-registry-tls-export-'))
  dirs.push(dir)
  return dir
}

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/acme/${name}`, import.meta.url), 'utf8')
}

function copyAcmeFixture(dir: string, name = 'acme-v3.json'): string {
  const path = join(dir, 'acme.json')
  writeFileSync(path, fixture(name))
  return path
}

function paths(dir: string) {
  return {
    hostname: 'www.example.com',
    acmeJsonPath: join(dir, 'acme.json'),
    certificatePath: join(dir, 'cert.pem'),
    privateKeyPath: join(dir, 'key.pem'),
    now: new Date('2026-06-01T00:00:00Z'),
  }
}

function importedPair(
  acmeJsonPath: string,
  configuredHostnames = ['www.example.com']
): { certificatePem: string; privateKeyPem: string } {
  const candidate = planAcmeImport(parseAcmeJson(readFileSync(acmeJsonPath, 'utf8')), {
    configuredHostnames,
    now: new Date('2026-06-01T00:00:00Z'),
  }).candidates[0]
  if (!candidate) throw new Error('fixture candidate missing')
  return candidate
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('buildRegistryTlsExport', () => {
  it('drops a legacy host:port from the configured registry hostname', () => {
    expect(buildRegistryTlsHostnameFromEnv(undefined)).toBe('')
    expect(buildRegistryTlsHostnameFromEnv(' registry.example.com ')).toBe('registry.example.com')
    expect(buildRegistryTlsHostnameFromEnv('registry.example.com:5000')).toBe(
      'registry.example.com'
    )
  })

  it('fills empty installer placeholders in place and then converges', () => {
    const dir = tempDir()
    const config = paths(dir)
    copyAcmeFixture(dir)
    writeFileSync(config.certificatePath, '')
    writeFileSync(config.privateKeyPath, '')
    const certBindView = join(dir, 'cert-bind-view.pem')
    linkSync(config.certificatePath, certBindView)
    const beforeInode = statSync(config.certificatePath).ino

    expect(exportBuildRegistryTls(config)).toMatchObject({ status: 'written' })

    expect(statSync(config.certificatePath).ino).toBe(beforeInode)
    expect(readFileSync(config.certificatePath, 'utf8')).toContain('-----BEGIN CERTIFICATE-----')
    expect(readFileSync(config.certificatePath, 'utf8')).toContain(BUILD_REGISTRY_TLS_MARKER)
    // Reading through another hard link emulates the already-mounted shim
    // file: in-place convergence is visible without recreating the container.
    expect(readFileSync(certBindView, 'utf8')).toBe(readFileSync(config.certificatePath, 'utf8'))

    expect(exportBuildRegistryTls(config)).toMatchObject({ status: 'current' })
  })

  it('is pending while the ACME store is absent or has no covering certificate', () => {
    const dir = tempDir()
    const config = paths(dir)
    writeFileSync(config.certificatePath, '')
    writeFileSync(config.privateKeyPath, '')

    expect(exportBuildRegistryTls(config)).toMatchObject({
      status: 'pending',
      reason: 'acme store is absent',
    })

    copyAcmeFixture(dir)
    expect(exportBuildRegistryTls({ ...config, hostname: 'registry.other.test' })).toMatchObject({
      status: 'pending',
      reason: 'no valid ACME certificate covers registry.other.test',
    })
    expect(readFileSync(config.certificatePath, 'utf8')).toBe('')
  })

  it('never overwrites non-empty TLS material without the ownership marker', () => {
    const dir = tempDir()
    const config = paths(dir)
    copyAcmeFixture(dir)
    writeFileSync(config.certificatePath, 'operator certificate\n')
    writeFileSync(config.privateKeyPath, 'operator key\n')

    expect(exportBuildRegistryTls(config)).toMatchObject({
      status: 'external',
      reason: 'operator-managed TLS material present but not usable for the registry host',
    })
    expect(readFileSync(config.certificatePath, 'utf8')).toBe('operator certificate\n')
    expect(readFileSync(config.privateKeyPath, 'utf8')).toBe('operator key\n')
  })

  it('preserves a usable operator-managed certificate pair', () => {
    const dir = tempDir()
    const config = { ...paths(dir), hostname: 'self-signed.example' }
    copyAcmeFixture(dir, 'self-signed.json')
    const pair = importedPair(config.acmeJsonPath, ['self-signed.example'])
    writeFileSync(config.certificatePath, pair.certificatePem)
    writeFileSync(config.privateKeyPath, pair.privateKeyPem)

    expect(exportBuildRegistryTls(config)).toMatchObject({
      status: 'external',
      reason: 'operator-managed TLS material present',
    })
    expect(readFileSync(config.certificatePath, 'utf8')).toBe(pair.certificatePem)
    expect(readFileSync(config.privateKeyPath, 'utf8')).toBe(pair.privateKeyPem)
  })

  it('stands down when certificate and key outputs are backed by the same file', () => {
    const dir = tempDir()
    const config = paths(dir)
    copyAcmeFixture(dir)
    writeFileSync(config.certificatePath, '')
    linkSync(config.certificatePath, config.privateKeyPath)

    // The compose default binds both targets to one shared empty-secret file
    // whenever the installer did not provision the builds wiring; the export
    // must never write there, and the shared file stays byte-identical.
    expect(exportBuildRegistryTls(config)).toEqual({
      status: 'pending',
      reason: 'certificate and key outputs are not distinct provisioned files',
    })
    expect(readFileSync(config.certificatePath, 'utf8')).toBe('')
  })
})
