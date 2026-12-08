import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PRE_DEPLOY_BACKUP_TIMEOUT_MS,
  imageMajor,
  preDeployBackupTimeoutMs,
  preDeployModeMatches,
} from './preDeployBackups.js'

describe('pre-deploy backup policy', () => {
  it('extracts only a numeric major from an image tag', () => {
    expect(imageMajor('postgres:16-alpine')).toBe('16')
    expect(imageMajor('nginx:1.27')).toBe('1')
    expect(imageMajor('registry.example:5000/team/app:v2.4')).toBe('2')
    expect(imageMajor('redis:7@sha256:' + 'a'.repeat(64))).toBe('7')
    expect(imageMajor('postgres:latest')).toBeNull()
    expect(imageMajor('postgres')).toBeNull()
    expect(imageMajor('ghcr.io/team/app@sha256:' + 'a'.repeat(64))).toBeNull()
    expect(imageMajor(null)).toBeNull()
  })

  it('selects always deployments and only real major changes for image-major', () => {
    expect(preDeployModeMatches('always', 'postgres:16', 'postgres:16')).toBe(true)
    expect(preDeployModeMatches('image-major', 'postgres:16', 'postgres:17')).toBe(true)
    expect(preDeployModeMatches('image-major', 'postgres:16.2', 'postgres:16.3')).toBe(false)
    // Unparseable tags can never prove a major change; the narrower rule
    // deliberately does not fire.
    expect(preDeployModeMatches('image-major', null, 'postgres:17')).toBe(false)
    expect(preDeployModeMatches('image-major', 'postgres:16', 'postgres:latest')).toBe(false)
  })

  it('clamps the wait so a typo cannot hang a deploy forever', () => {
    expect(preDeployBackupTimeoutMs(undefined)).toBe(DEFAULT_PRE_DEPLOY_BACKUP_TIMEOUT_MS)
    expect(preDeployBackupTimeoutMs(Number.NaN)).toBe(DEFAULT_PRE_DEPLOY_BACKUP_TIMEOUT_MS)
    expect(preDeployBackupTimeoutMs(0)).toBe(1_000)
    expect(preDeployBackupTimeoutMs(120_000)).toBe(120_000)
    expect(preDeployBackupTimeoutMs(24 * 60 * 60_000)).toBe(60 * 60_000)
  })
})
