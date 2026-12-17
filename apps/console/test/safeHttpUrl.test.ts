import { describe, expect, it } from 'vitest'
import { safeHttpUrl } from '../app/utils/safeHttpUrl'

describe('safeHttpUrl', () => {
  it('accepts https URLs by default and when explicitly allowed', () => {
    expect(safeHttpUrl('https://example.test/advisory', { allow: ['https:'] })).toBe(
      'https://example.test/advisory'
    )
    expect(safeHttpUrl('HTTPS://example.test/advisory', { allow: ['https:'] })).toBe(
      'HTTPS://example.test/advisory'
    )
    expect(safeHttpUrl('https://example.test')).toBe('https://example.test')
  })

  it('rejects script, data, legacy script and file schemes', () => {
    for (const value of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
    ]) {
      expect(safeHttpUrl(value, { allow: ['https:'] }), value).toBeNull()
    }
  })

  it('rejects scheme-relative, relative and malformed values', () => {
    for (const value of [
      '//evil.test/advisory',
      '/relative/path',
      'example.test/advisory',
      'https://',
      'https://exa mple.test',
      'not a url',
      '',
      '   ',
    ]) {
      expect(safeHttpUrl(value, { allow: ['https:'] }), value).toBeNull()
    }
    expect(safeHttpUrl(null)).toBeNull()
    expect(safeHttpUrl(undefined)).toBeNull()
  })

  it('allows http only when the caller opts in', () => {
    expect(safeHttpUrl('http://preview.local.test/', { allow: ['https:'] })).toBeNull()
    expect(safeHttpUrl('http://preview.local.test/', { allow: ['https:', 'http:'] })).toBe(
      'http://preview.local.test/'
    )
    expect(safeHttpUrl('https://preview.local.test/', { allow: ['http:'] })).toBeNull()
  })
})
