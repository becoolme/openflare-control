import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { importLegacyGitHubApp } from './githubAppImport.js'
import { createSecretsCipher } from './secretsCipher.js'

const KEYS = [
  'GITHUB_APP_ID',
  'GITHUB_APP_ID_FILE',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_PRIVATE_KEY_FILE',
]
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]))
const secrets = createSecretsCipher('github-app-import-unit-key-0001')
let dir: string | undefined

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

describe('importLegacyGitHubApp', () => {
  it('skips without throwing when the mounted private key is unreadable', async () => {
    dir = mkdtempSync(join(tmpdir(), 'gh-import-'))
    process.env.GITHUB_APP_ID = '123456'
    process.env.GITHUB_APP_PRIVATE_KEY_FILE = join(dir, 'missing-key')
    const query = vi.fn()
    const log = vi.fn()
    await expect(
      importLegacyGitHubApp({ query } as never, { secrets, log })
    ).resolves.toBeUndefined()
    expect(query).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith(expect.stringContaining('unreadable by the plane'))
    expect(log.mock.calls.flat().join('\n')).not.toContain(dir)
  })

  it('skips without throwing when the mounted private key is empty', async () => {
    dir = mkdtempSync(join(tmpdir(), 'gh-import-'))
    const file = join(dir, 'key')
    writeFileSync(file, '  \n')
    chmodSync(file, 0o600)
    process.env.GITHUB_APP_ID = '123456'
    process.env.GITHUB_APP_PRIVATE_KEY_FILE = file
    const query = vi.fn()
    await expect(importLegacyGitHubApp({ query } as never, { secrets })).resolves.toBeUndefined()
    expect(query).not.toHaveBeenCalled()
  })

  it('does nothing when no App is configured', async () => {
    delete process.env.GITHUB_APP_ID
    delete process.env.GITHUB_APP_ID_FILE
    const query = vi.fn()
    await importLegacyGitHubApp({ query } as never, { secrets })
    expect(query).not.toHaveBeenCalled()
  })
})
