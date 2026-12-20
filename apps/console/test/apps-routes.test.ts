import { describe, expect, it } from 'vitest'
import { declaredContainerClasses, workerContainersPath } from '~/utils/containers'
import { legacyContainersRedirect, legacyUsageRedirect } from '~/utils/legacyRoutes'
import { appSource } from '~/utils/appGitSource'
import {
  APPS_PAGE,
  NEW_APP_PAGE,
  RESERVED_APP_NAMES,
  createErrors,
  emptyCreateDraft,
  isReservedAppName,
  standalonePath,
} from '~/utils/standaloneContainers'

const seg = (path: string) => path.split('/').filter(Boolean)

describe('legacy usage redirect', () => {
  it('moves /usage to observability metrics with query and hash', () => {
    expect(legacyUsageRedirect({ windowMs: '3600000' }, '#workers')).toEqual({
      path: '/observability/metrics',
      query: { windowMs: '3600000' },
      hash: '#workers',
    })
  })
})

describe('old /containers URLs', () => {
  it('sends the list to /apps and keeps the other filters', () => {
    expect(legacyContainersRedirect([], { project: 'shop', kind: 'standalone' })).toEqual({
      path: '/apps',
      query: { project: 'shop' },
      hash: '',
    })
    expect(legacyContainersRedirect([], {})).toEqual({ path: '/apps', query: {}, hash: '' })
  })

  it('sends the worker-only list filter to /workers', () => {
    expect(legacyContainersRedirect([], { kind: 'worker', project: 'shop' })).toEqual({
      path: '/workers',
      query: {},
      hash: '',
    })
  })

  it('opens the image form for /containers/new', () => {
    expect(legacyContainersRedirect(seg('new'), { team: 't1' })).toEqual({
      path: '/apps/new',
      query: { team: 't1', source: 'image' },
      hash: '',
    })
  })

  it('moves registry credentials under /apps', () => {
    expect(legacyContainersRedirect(seg('registry-credentials'), {}, '#add')).toEqual({
      path: '/apps/registry-credentials',
      query: {},
      hash: '#add',
    })
  })

  it('moves every app detail tab and keeps ?team=', () => {
    for (const tab of [
      '',
      '/deployments',
      '/metrics',
      '/logs',
      '/variables',
      '/domains',
      '/volumes',
      '/migration',
      '/settings',
    ]) {
      expect(legacyContainersRedirect(seg(`s/api${tab}`), { team: 'team 1' })).toEqual({
        path: `/apps/api${tab}`,
        query: { team: 'team 1' },
        hash: '',
      })
    }
  })

  it('re-encodes the app name', () => {
    expect(legacyContainersRedirect(['s', 'a b'], {})).toMatchObject({ path: '/apps/a%20b' })
  })

  it('leaves /containers/:class to the page, which asks the plane for the worker', () => {
    expect(legacyContainersRedirect(seg('Sandbox'), { workerId: 'w1' })).toBeNull()
    // A bare `s` was a class URL before too.
    expect(legacyContainersRedirect(seg('s'), {})).toBeNull()
  })

  it('falls back to /apps for anything else under /containers', () => {
    expect(legacyContainersRedirect(seg('Sandbox/extra'), {})).toMatchObject({ path: '/apps' })
    expect(legacyContainersRedirect(seg('new/extra'), {})).toMatchObject({ path: '/apps' })
  })
})

describe('app paths', () => {
  it('builds /apps paths', () => {
    expect(APPS_PAGE).toBe('/apps')
    expect(NEW_APP_PAGE).toBe('/apps/new')
    expect(standalonePath({ name: 'api', teamId: 't1' })).toBe('/apps/api?team=t1')
    expect(standalonePath({ name: 'api', teamId: 't1' }, '/logs')).toBe('/apps/api/logs?team=t1')
  })

  it('reports a connected repository over the current image', () => {
    expect(appSource({ image: 'ghcr.io/acme/api:1' })).toBe('image')
    expect(appSource({ image: null })).toBe('image')
    expect(
      appSource({
        image: 'ghcr.io/acme/api:1',
        git: { repository: 'acme/api', branch: 'main', status: 'ACTIVE' },
      })
    ).toBe('git')
  })

  it('reserves the names of static pages under /apps', () => {
    expect(RESERVED_APP_NAMES).toEqual(['new', 'registry-credentials'])
    expect(isReservedAppName('new')).toBe(true)
    expect(isReservedAppName('api')).toBe(false)
    const draft = { ...emptyCreateDraft(), name: 'registry-credentials', image: 'nginx:1' }
    expect(createErrors(draft)).toContain(
      '"registry-credentials" is reserved by the console; pick another name.'
    )
  })
})

describe('worker containers tab', () => {
  it('links to the worker tab and preselects a class', () => {
    expect(workerContainersPath({ name: 'my worker', teamId: 't 1' })).toBe(
      '/workers/my%20worker/containers?team=t%201'
    )
    expect(workerContainersPath({ name: 'w', teamId: 't' }, 'Sandbox')).toBe(
      '/workers/w/containers?team=t&class=Sandbox'
    )
  })

  it('reads classes from the active version only', () => {
    const detail = {
      worker: { activeVersionId: 'v2' },
      versions: [
        { versionId: 'v3', containers: [{ className: 'Next' }] },
        {
          versionId: 'v2',
          containers: [
            { className: 'Sandbox' },
            { className: 'Worker' },
            { className: 'Sandbox' },
            {},
          ],
        },
      ],
    }
    expect(declaredContainerClasses(detail)).toEqual(['Sandbox', 'Worker'])
  })

  it('has no classes without an active version or declarations', () => {
    expect(declaredContainerClasses(null)).toEqual([])
    expect(declaredContainerClasses({ worker: { activeVersionId: null }, versions: [] })).toEqual(
      []
    )
    expect(
      declaredContainerClasses({
        worker: { activeVersionId: 'v1' },
        versions: [{ versionId: 'v1' }],
      })
    ).toEqual([])
    expect(
      declaredContainerClasses({
        worker: { activeVersionId: 'v1' },
        versions: [{ versionId: 'v1', containers: [] }],
      })
    ).toEqual([])
  })
})
