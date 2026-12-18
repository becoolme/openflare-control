import { describe, expect, it } from 'vitest'
import {
  DEFAULT_HELLO_INGRESS,
  HELLO_VERIFY_FAILED_EXIT_CODE,
  resolveHelloIngress,
} from './helloIngress.js'

describe('hello ingress resolution', () => {
  it('prefers an explicit INGRESS override over the registered endpoint', () => {
    expect(resolveHelloIngress('http://127.0.0.1:18080', ['172.31.42.1:18080'])).toBe(
      'http://127.0.0.1:18080'
    )
  })

  it('uses the registered gateway endpoint under the containers overlay', () => {
    // docker-compose.all-in-one.containers.yml moves of-host to the host
    // network namespace; cell-init registers the bridge gateway
    // (172.31.42.1:18080) as the cell endpoint, which is the address the
    // plane container can actually resolve.
    expect(resolveHelloIngress(undefined, ['172.31.42.1:18080'])).toBe('http://172.31.42.1:18080/')
  })

  it('uses the first parseable registered endpoint', () => {
    expect(resolveHelloIngress(undefined, ['of-host:8080', '172.31.42.1:18080'])).toBe(
      'http://of-host:8080/'
    )
    expect(resolveHelloIngress(undefined, ['not an endpoint', '172.31.42.1:18080'])).toBe(
      'http://172.31.42.1:18080/'
    )
  })

  it('brackets IPv6 endpoints', () => {
    expect(resolveHelloIngress(undefined, ['[fd00::1]:8080'])).toBe('http://[fd00::1]:8080/')
  })

  it('falls back to the historical default without a usable endpoint', () => {
    for (const endpoints of [undefined, null, [], [''], [42], 'of-host:8080', {}]) {
      expect(resolveHelloIngress(undefined, endpoints), String(endpoints)).toBe(
        DEFAULT_HELLO_INGRESS
      )
    }
    expect(DEFAULT_HELLO_INGRESS).toBe('http://of-host:8080')
  })

  it('keeps the verification-failure exit code pinned for the host wrapper', () => {
    expect(HELLO_VERIFY_FAILED_EXIT_CODE).toBe(2)
  })
})
