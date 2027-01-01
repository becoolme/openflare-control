import { OfControlError } from 'openflare-control'
import { describe, expect, it } from 'vitest'
import {
  assertDeployHookEnv,
  DeployHookRateLimiter,
  deployHookCachePolicy,
  deployHookTriggerPath,
  isDeployHookTriggerRoute,
  parseDeployHookParams,
  pickDeployHookTarget,
} from './deployHook.js'

const parse = (qs: string) => parseDeployHookParams(new URLSearchParams(qs))

function errorOf(fn: () => unknown): OfControlError {
  try {
    fn()
  } catch (error) {
    if (error instanceof OfControlError) return error
    throw error
  }
  throw new Error('expected the call to throw')
}

describe('parseDeployHookParams', () => {
  it('defaults to build=latest with the cache on and no env', () => {
    expect(parse('')).toEqual({ build: 'latest', cache: true })
  })

  it('parses the documented example ?env=prod&build=latest&cache=0', () => {
    expect(parse('env=prod&build=latest&cache=0')).toEqual({
      env: 'prod',
      build: 'latest',
      cache: false,
    })
  })

  it('accepts build=current and the cache spellings', () => {
    expect(parse('build=current&cache=true')).toEqual({ build: 'current', cache: true })
    expect(parse('cache=1')).toEqual({ build: 'latest', cache: true })
    expect(parse('cache=false')).toEqual({ build: 'latest', cache: false })
  })

  it('names unknown and repeated keys instead of ending the message empty', () => {
    const unknown = errorOf(() => parse('env=prod&bogus=1'))
    expect(unknown.status).toBe(400)
    expect(unknown.errorCode).toBe('OF_DEPLOY_HOOK_PARAM_INVALID')
    expect(unknown.message).toContain('"bogus"')
    const repeated = errorOf(() => parse('env=prod&env=staging'))
    expect(repeated.message).toContain('"env"')
    expect(repeated.message).toContain('once')
  })

  it('rejects invalid values naming the key and the value', () => {
    expect(errorOf(() => parse('build=newest')).message).toContain('"build" value "newest"')
    expect(errorOf(() => parse('cache=maybe')).message).toContain('"cache" value "maybe"')
    expect(errorOf(() => parse('env=Prod')).message).toContain('"env" value "Prod"')
  })
})

describe('deployHookCachePolicy', () => {
  it('maps cache=0 to off and the default to per-project', () => {
    expect(deployHookCachePolicy({ build: 'latest', cache: false })).toEqual({ mode: 'off' })
    expect(deployHookCachePolicy({ build: 'latest', cache: true })).toEqual({
      mode: 'per-project',
    })
  })
})

describe('pickDeployHookTarget', () => {
  const candidates = [
    { id: 'team:api-prod', environment: 'prod' },
    { id: 'team:api-staging', environment: 'staging' },
  ]

  it('selects the matching environment when env is given', () => {
    expect(
      pickDeployHookTarget(candidates, { env: 'staging', build: 'latest', cache: true }, 'Worker')
        .id
    ).toBe('team:api-staging')
  })

  it('refuses to guess when the name exists in several environments', () => {
    const error = errorOf(() =>
      pickDeployHookTarget(candidates, { build: 'latest', cache: true }, 'Worker')
    )
    expect(error.status).toBe(409)
    expect(error.errorCode).toBe('OF_DEPLOY_HOOK_ENV_REQUIRED')
    expect(error.message).toContain('prod')
    expect(error.message).toContain('staging')
  })

  it('reports the available environments on a mismatch', () => {
    const error = errorOf(() =>
      pickDeployHookTarget(candidates, { env: 'qa', build: 'latest', cache: true }, 'Worker')
    )
    expect(error.errorCode).toBe('OF_DEPLOY_HOOK_ENV_MISMATCH')
    expect(error.message).toContain('"qa"')
  })

  it('takes the only candidate when no env is given', () => {
    expect(
      pickDeployHookTarget([candidates[0]!], { build: 'current', cache: true }, 'Worker').id
    ).toBe('team:api-prod')
  })
})

describe('assertDeployHookEnv', () => {
  it('accepts an absent or matching env and rejects a mismatch', () => {
    expect(() =>
      assertDeployHookEnv('prod', { build: 'latest', cache: true }, 'Container')
    ).not.toThrow()
    expect(() =>
      assertDeployHookEnv('prod', { env: 'prod', build: 'latest', cache: true }, 'Container')
    ).not.toThrow()
    const error = errorOf(() =>
      assertDeployHookEnv('prod', { env: 'staging', build: 'latest', cache: true }, 'Container')
    )
    expect(error.errorCode).toBe('OF_DEPLOY_HOOK_ENV_MISMATCH')
    expect(error.message).toContain('"staging"')
  })
})

describe('secret-URL trigger routing', () => {
  it('builds per-kind trigger paths', () => {
    expect(deployHookTriggerPath('worker', 'dh_1', 'dhk_s')).toBe(
      '/api/v1/deploy-hooks/workers/dh_1/dhk_s/trigger'
    )
    expect(deployHookTriggerPath('app', 'dh_2', 'dhk_s')).toBe(
      '/api/v1/deploy-hooks/containers/dh_2/dhk_s/trigger'
    )
  })

  it('exempts only POST trigger paths from management auth', () => {
    expect(
      isDeployHookTriggerRoute('POST', '/api/v1/deploy-hooks/workers/dh_1/dhk_s/trigger')
    ).toBe(true)
    expect(
      isDeployHookTriggerRoute('POST', '/api/v1/deploy-hooks/containers/dh_2/dhk_s/trigger')
    ).toBe(true)
    expect(isDeployHookTriggerRoute('GET', '/api/v1/deploy-hooks/workers/dh_1/dhk_s/trigger')).toBe(
      false
    )
    expect(isDeployHookTriggerRoute('POST', '/api/v1/deploy-hooks/workers/dh_1/trigger')).toBe(
      false
    )
    expect(
      isDeployHookTriggerRoute('POST', '/api/v1/cells/local/teams/t/workers/w/deploy-hook')
    ).toBe(false)
  })

  it('rate-limits per hook over a sliding window', () => {
    const limiter = new DeployHookRateLimiter(2, 1000)
    expect(limiter.allow('dh_1', 0)).toBe(true)
    expect(limiter.allow('dh_1', 100)).toBe(true)
    expect(limiter.allow('dh_1', 200)).toBe(false)
    expect(limiter.allow('dh_2', 200)).toBe(true)
    expect(limiter.allow('dh_1', 1001)).toBe(true)
  })
})
