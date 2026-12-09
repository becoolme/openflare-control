import { describe, expect, it } from 'vitest'
import { assertBackupEndpoint } from './admin/backups.js'

describe('backup endpoint egress policy', () => {
  it('rejects loopback, link-local and cloud metadata literals', () => {
    for (const endpoint of [
      'http://127.0.0.1:9000',
      'http://[::1]:9000',
      'http://localhost:9000',
      'http://169.254.10.20',
      'http://169.254.169.254',
      'http://100.100.100.200',
      'http://[fd00:ec2::254]',
      'http://[fe80::1]',
      'http://metadata',
      'http://metadata.google.internal',
    ]) {
      expect(() => assertBackupEndpoint(endpoint), endpoint).toThrow(/endpoint host is not allowed/)
    }
  })

  it('accepts private-network literals and plain DNS names', () => {
    for (const endpoint of [
      'http://10.0.0.20:9000',
      'http://172.16.0.10',
      'http://192.168.1.20',
      'http://[fd12::5]:9000',
      'https://minio.example.com',
      'http://minio:9000/backups',
    ]) {
      expect(() => assertBackupEndpoint(endpoint), endpoint).not.toThrow()
    }
  })
})
