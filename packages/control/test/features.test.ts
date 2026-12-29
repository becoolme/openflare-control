import { describe, expect, it } from 'vitest'
import {
  OF_FEATURE_DEFINITIONS,
  OfFeatureRegistryError,
  extensionFeatureDefinitions,
  extensionFeatureId,
  resolveFeatureStates,
  resolveTeamFeatureStates,
  validateFeatureDefinitions,
  type OfExtensionAvailability,
  type OfFeatureDefinition,
} from '../src/index.js'

function ownership(): OfFeatureDefinition['owns'] {
  return {
    navItems: [],
    consoleRoutes: [],
    apiRoutes: [],
    backgroundJobs: [],
    mcpTools: [],
  }
}

function definition(overrides: Partial<OfFeatureDefinition> & { id: string }): OfFeatureDefinition {
  return {
    stage: 'stable',
    default: true,
    scopes: ['instance'],
    dependsOn: [],
    requires: {},
    owns: ownership(),
    ...overrides,
  }
}

const capableCell = {
  id: 'cell-a',
  capabilities: { cron: true, assets: true, kv: true, browserRun: true },
}

describe('feature registry', () => {
  it('registers the phase-one features as stable, instance-scoped and default-on', () => {
    expect(OF_FEATURE_DEFINITIONS.map((feature) => feature.id)).toEqual([
      'apps',
      'workerContainers',
      'imageBuilds',
      'gitDeploy',
      'previews',
      'browserRun',
      'analytics',
      'mcp',
      'extensions',
      'queues',
      'hyperdrive',
      'workflows',
      'durableObjects',
      'r2PublicAccess',
      'd1TimeTravel',
      'tcpIngress',
    ])
    const stable = OF_FEATURE_DEFINITIONS.filter((feature) => feature.id !== 'tcpIngress')
    for (const feature of stable) {
      expect(feature.stage).toBe('stable')
      expect(feature.default).toBe(true)
    }
    // Opt-in: off until an operator enables it and a team turns it on.
    const tcpIngress = OF_FEATURE_DEFINITIONS.find((feature) => feature.id === 'tcpIngress')
    expect(tcpIngress).toMatchObject({ stage: 'labs', default: false })
    expect(tcpIngress?.requires.capabilities?.all).toEqual(['tcpIngress'])
    for (const feature of OF_FEATURE_DEFINITIONS.slice(0, 9)) {
      expect(feature.scopes).toEqual(['instance'])
    }
    for (const feature of OF_FEATURE_DEFINITIONS.slice(9)) {
      expect(feature.scopes).toEqual(['instance', 'team'])
    }
    expect(OF_FEATURE_DEFINITIONS.find((feature) => feature.id === 'mcp')?.owns.mcpTools).toEqual([
      'search',
      'execute',
      'access-request',
    ])
  })

  it('ties capability-gated surfaces to the capabilities that gate the whole feature', () => {
    const browserRun = OF_FEATURE_DEFINITIONS.find((feature) => feature.id === 'browserRun')
    expect(browserRun?.requires.capabilities?.all).toEqual(['browser'])

    const analytics = OF_FEATURE_DEFINITIONS.find((feature) => feature.id === 'analytics')
    expect(analytics?.requires.capabilities?.all).toEqual(['analyticsEngine'])
    expect(analytics?.owns.consoleRoutes).toEqual([
      '/observability/analytics',
      '/workers/:name/analytics',
    ])
  })

  it('assigns build-only container routes to imageBuilds rather than the base app surface', () => {
    const apps = OF_FEATURE_DEFINITIONS.find((feature) => feature.id === 'apps')
    const imageBuilds = OF_FEATURE_DEFINITIONS.find((feature) => feature.id === 'imageBuilds')
    const cancel =
      'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/deployments/:deploymentId/cancel'
    const dockerfile =
      'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/deployments/:deploymentId/dockerfile'
    expect(apps?.owns.apiRoutes).not.toContain(cancel)
    expect(apps?.owns.apiRoutes).not.toContain(dockerfile)
    expect(imageBuilds?.owns.apiRoutes).toContain(cancel)
    expect(imageBuilds?.owns.apiRoutes).toContain(dockerfile)
  })

  it('covers saved-version previews without making the whole previews feature depend on git', () => {
    const previews = OF_FEATURE_DEFINITIONS.find((feature) => feature.id === 'previews')
    expect(previews?.dependsOn).toEqual([])
    expect(previews?.owns.apiRoutes).toEqual(
      expect.arrayContaining([
        'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/version-previews',
        'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/version-previews/:previewId',
        'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/version-previews/:previewId/link',
        'DELETE /api/v1/cells/:cellId/teams/:teamId/workers/:name/version-previews/:previewId',
        'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/versions/:versionId/preview',
      ])
    )
  })

  it('keeps shared inventory routes and private runner channels outside exclusive API ownership', () => {
    const workerContainers = OF_FEATURE_DEFINITIONS.find(
      (feature) => feature.id === 'workerContainers'
    )
    expect(workerContainers?.owns.apiRoutes).not.toContain('GET /api/v1/cells/:cellId/containers')
    expect(workerContainers?.owns.apiRoutes).toContain(
      'GET /api/v1/cells/:cellId/containers/:className'
    )
    const apps = OF_FEATURE_DEFINITIONS.find((feature) => feature.id === 'apps')
    expect(apps?.owns.apiRoutes).not.toContain('GET /api/v1/teams/:teamId/registry-credentials')
    expect(
      OF_FEATURE_DEFINITIONS.flatMap((feature) => feature.owns.apiRoutes).filter((route) =>
        route.includes('/api/internal/')
      )
    ).toEqual([])
  })
})

describe('feature resolver overrides', () => {
  const definitions = [definition({ id: 'feature', default: false })]

  it('uses the default when no override exists and honors explicit overrides', () => {
    const base = { definitions, cells: [capableCell] }
    expect(resolveFeatureStates(base).feature).toMatchObject({
      status: 'off',
      overridden: false,
      default: false,
      stage: 'stable',
    })
    expect(resolveFeatureStates({ ...base, overrides: { feature: true } }).feature).toMatchObject({
      status: 'on',
      overridden: true,
    })
    expect(resolveFeatureStates({ ...base, overrides: { feature: false } }).feature).toMatchObject({
      status: 'off',
      overridden: true,
    })
  })

  it('ignores unknown override ids instead of rejecting resolution', () => {
    const states = resolveFeatureStates({
      definitions,
      overrides: { futureFeature: true, feature: true },
      cells: [capableCell],
    })
    expect(Object.keys(states)).toEqual(['feature'])
    expect(states.feature?.status).toBe('on')
  })

  it('reads only own override and provisioning entries', () => {
    const inheritedOverrides = Object.create({ feature: true }) as Record<string, boolean>
    expect(
      resolveFeatureStates({ definitions, overrides: inheritedOverrides, cells: [capableCell] })
        .feature
    ).toMatchObject({ status: 'off', overridden: false })

    const provisioned = [definition({ id: 'provisioned', requires: { provisioned: 'pipeline' } })]
    const inheritedProvisioning = Object.create({ pipeline: true }) as Record<string, boolean>
    expect(
      resolveFeatureStates({
        definitions: provisioned,
        provisioning: inheritedProvisioning,
        cells: [capableCell],
      }).provisioned
    ).toMatchObject({ status: 'unavailable', reason: { code: 'not_installed' } })
  })
})

describe('feature resolver truth table', () => {
  type Override = 'absent' | 'on' | 'off'
  type Provisioned = boolean
  type Capable = 'capable' | 'missing' | 'unknown'
  type Dependency = 'on' | 'off' | 'unavailable'

  const dependencyOn = definition({ id: 'dependency' })
  const target = definition({
    id: 'target',
    dependsOn: ['dependency'],
    requires: { provisioned: 'pipeline', capabilities: { all: ['browserRun'] } },
  })

  const cases: {
    override: Override
    provisioned: Provisioned
    capable: Capable
    dependency: Dependency
    status: 'on' | 'off' | 'unavailable'
    reason?: 'not_installed' | 'capability_missing' | 'dependency_off' | 'capability_unknown'
  }[] = []
  for (const override of ['absent', 'on', 'off'] as const) {
    for (const provisioned of [true, false]) {
      for (const capable of ['capable', 'missing', 'unknown'] as const) {
        for (const dependency of ['on', 'off', 'unavailable'] as const) {
          const expected =
            override === 'off'
              ? { status: 'off' as const }
              : dependency !== 'on'
                ? { status: 'unavailable' as const, reason: 'dependency_off' as const }
                : !provisioned
                  ? { status: 'unavailable' as const, reason: 'not_installed' as const }
                  : capable === 'unknown'
                    ? { status: 'unavailable' as const, reason: 'capability_unknown' as const }
                    : capable === 'missing'
                      ? { status: 'unavailable' as const, reason: 'capability_missing' as const }
                      : { status: 'on' as const }
          cases.push({ override, provisioned, capable, dependency, ...expected })
        }
      }
    }
  }

  it.each(cases)(
    'override=$override provisioned=$provisioned capable=$capable dependency=$dependency',
    ({ override, provisioned, capable, dependency, status, reason }) => {
      const dependencyDefinition =
        dependency === 'on'
          ? dependencyOn
          : dependency === 'off'
            ? definition({ id: 'dependency', default: false })
            : definition({
                id: 'dependency',
                requires: { capabilities: { all: ['kv'] } },
              })
      const capabilities =
        capable === 'unknown'
          ? null
          : {
              cron: true,
              assets: true,
              browserRun: capable === 'capable',
              kv: dependency !== 'unavailable',
            }
      const states = resolveFeatureStates({
        definitions: [target, dependencyDefinition],
        overrides: override === 'absent' ? {} : { target: override === 'on' },
        provisioning: { pipeline: provisioned },
        cells: [{ id: 'cell-a', capabilities }],
      })
      expect(states.target).toMatchObject({
        status,
        overridden: override !== 'absent',
        default: true,
        stage: 'stable',
      })
      expect(states.target?.reason?.code).toBe(reason)
    }
  )
})

describe('feature resolver prerequisites', () => {
  const provisionedFeature = definition({
    id: 'provisionedFeature',
    requires: { provisioned: 'examplePipeline' },
  })
  const capableFeature = definition({
    id: 'capableFeature',
    requires: { capabilities: { all: ['kv'] } },
  })

  it('requires the named provisioning check to be exactly true', () => {
    const input = { definitions: [provisionedFeature], cells: [capableCell] }
    expect(resolveFeatureStates(input).provisionedFeature).toMatchObject({
      status: 'unavailable',
      reason: { code: 'not_installed', check: 'examplePipeline' },
    })
    expect(
      resolveFeatureStates({ ...input, provisioning: { examplePipeline: false } })
        .provisionedFeature
    ).toMatchObject({ status: 'unavailable', reason: { code: 'not_installed' } })
    expect(
      resolveFeatureStates({ ...input, provisioning: { examplePipeline: true } }).provisionedFeature
    ).toMatchObject({ status: 'on', overridden: false })
  })

  it('keeps an explicit enable override while making the feature unavailable when capability is lost', () => {
    const input = {
      definitions: [capableFeature],
      overrides: { capableFeature: true },
      provisioning: {},
    }
    expect(
      resolveFeatureStates({
        ...input,
        cells: [{ id: 'cell-a', capabilities: { cron: true, assets: true, kv: false } }],
      }).capableFeature
    ).toEqual({
      status: 'unavailable',
      reason: { code: 'capability_missing', missingKeys: ['kv'], cells: ['cell-a'] },
      overridden: true,
      default: true,
      stage: 'stable',
    })
  })

  it('distinguishes a known unsupported cell from an unknown capability answer', () => {
    expect(
      resolveFeatureStates({
        definitions: [capableFeature],
        cells: [{ id: 'cell-a', capabilities: null }],
      }).capableFeature
    ).toMatchObject({
      status: 'unavailable',
      reason: { code: 'capability_unknown', cells: ['cell-a'] },
    })
    expect(
      resolveFeatureStates({ definitions: [capableFeature], cells: [] }).capableFeature
    ).toMatchObject({
      status: 'unavailable',
      reason: { code: 'capability_unknown', cells: [] },
    })
  })

  it('treats one satisfying cell as enough in a mixed fleet', () => {
    expect(
      resolveFeatureStates({
        definitions: [capableFeature],
        cells: [
          { id: 'old-cell', capabilities: { cron: true, assets: true, kv: false } },
          capableCell,
        ],
      }).capableFeature
    ).toMatchObject({ status: 'on' })
  })

  it('prefers capability_unknown when no cell is known to satisfy the requirement', () => {
    expect(
      resolveFeatureStates({
        definitions: [capableFeature],
        cells: [
          { id: 'old-cell', capabilities: { cron: true, assets: true, kv: false } },
          { id: 'new-cell', capabilities: null },
        ],
      }).capableFeature
    ).toMatchObject({
      status: 'unavailable',
      reason: { code: 'capability_unknown', cells: ['new-cell'] },
    })
  })

  it('requires every all bit and at least one any bit on the same cell', () => {
    const either = definition({
      id: 'either',
      requires: { capabilities: { all: ['browserRun'], any: ['kv', 'analyticsEngine'] } },
    })
    const cells = (capabilities: Record<string, boolean>) => [
      { id: 'cell-a', capabilities: { cron: true, assets: true, ...capabilities } },
    ]
    expect(
      resolveFeatureStates({
        definitions: [either],
        cells: cells({ browserRun: true, kv: false, analyticsEngine: true }),
      }).either?.status
    ).toBe('on')
    expect(
      resolveFeatureStates({
        definitions: [either],
        cells: cells({ browserRun: true, kv: false, analyticsEngine: false }),
      }).either
    ).toMatchObject({
      status: 'unavailable',
      reason: {
        code: 'capability_missing',
        missingKeys: ['kv', 'analyticsEngine'],
        cells: ['cell-a'],
      },
    })
    expect(
      resolveFeatureStates({
        definitions: [either],
        cells: cells({ browserRun: false, kv: true }),
      }).either
    ).toMatchObject({
      status: 'unavailable',
      reason: { code: 'capability_missing', missingKeys: ['browserRun'], cells: ['cell-a'] },
    })
  })

  it('does not evaluate prerequisites once an override or default turns the feature off', () => {
    const off = definition({
      id: 'offFeature',
      default: false,
      dependsOn: ['missingDependencyWillBeRegistered'],
      requires: { provisioned: 'missing', capabilities: { all: ['kv'] } },
    })
    const dependency = definition({ id: 'missingDependencyWillBeRegistered', default: false })
    const states = resolveFeatureStates({ definitions: [off, dependency], cells: [] })
    expect(states.offFeature).toMatchObject({ status: 'off', overridden: false })
    expect(states.offFeature?.reason).toBeUndefined()
  })
})

describe('feature resolver dependencies', () => {
  const dependency = definition({ id: 'dependency' })
  const target = definition({ id: 'target', dependsOn: ['dependency'] })

  it('resolves through dependencies and reports direct blockers', () => {
    expect(
      resolveFeatureStates({ definitions: [dependency, target], cells: [capableCell] }).target
    ).toMatchObject({ status: 'on' })

    expect(
      resolveFeatureStates({
        definitions: [dependency, target],
        overrides: { dependency: false },
        cells: [capableCell],
      }).target
    ).toEqual({
      status: 'unavailable',
      reason: { code: 'dependency_off', featureIds: ['dependency'] },
      overridden: false,
      default: true,
      stage: 'stable',
    })
  })

  it('treats an unavailable dependency as off for its dependents', () => {
    const unavailableDependency = definition({
      id: 'dependency',
      requires: { capabilities: { all: ['kv'] } },
    })
    expect(
      resolveFeatureStates({
        definitions: [unavailableDependency, target],
        cells: [{ id: 'cell-a', capabilities: { cron: true, assets: true, kv: false } }],
      }).target
    ).toMatchObject({
      status: 'unavailable',
      reason: { code: 'dependency_off', featureIds: ['dependency'] },
    })
  })

  it('reports only direct dependency ids on a transitive chain', () => {
    const chain = [
      definition({ id: 'root', default: false }),
      definition({ id: 'middle', dependsOn: ['root'] }),
      definition({ id: 'leaf', dependsOn: ['middle'] }),
    ]
    expect(resolveFeatureStates({ definitions: chain, cells: [capableCell] }).leaf).toMatchObject({
      status: 'unavailable',
      reason: { code: 'dependency_off', featureIds: ['middle'] },
    })
  })

  it('keeps an explicit off state even when its dependency is unavailable', () => {
    const states = resolveFeatureStates({
      definitions: [dependency, target],
      overrides: { dependency: false, target: false },
      cells: [capableCell],
    })
    expect(states.target).toMatchObject({ status: 'off', overridden: true })
    expect(states.target?.reason).toBeUndefined()
  })
})

describe('team feature resolution', () => {
  const teamFeature = definition({ id: 'teamFeature', scopes: ['instance', 'team'] })
  const instanceOnly = definition({ id: 'instanceOnly' })
  const definitions = [teamFeature, instanceOnly]
  const base = { definitions, cells: [capableCell] }

  it('omits instance-only features and follows the team default inside an enabled ceiling', () => {
    const states = resolveTeamFeatureStates(base)
    expect(Object.keys(states)).toEqual(['teamFeature'])
    expect(states.teamFeature).toMatchObject({ status: 'on', overridden: false })
  })

  it('lets a team disable and re-enable inside the instance ceiling', () => {
    expect(
      resolveTeamFeatureStates({ ...base, teamOverrides: { teamFeature: false } }).teamFeature
    ).toMatchObject({ status: 'off', overridden: true })
    expect(
      resolveTeamFeatureStates({ ...base, teamOverrides: { teamFeature: true } }).teamFeature
    ).toMatchObject({ status: 'on', overridden: true })
  })

  it('makes instance off win over a team enable', () => {
    const states = resolveTeamFeatureStates({
      ...base,
      overrides: { teamFeature: false },
      teamOverrides: { teamFeature: true },
    })
    expect(states.teamFeature).toMatchObject({ status: 'off', overridden: true })
  })

  it('passes instance unavailability through as the ceiling rather than hiding it as off', () => {
    const capabilityFeature = definition({
      id: 'capabilityFeature',
      scopes: ['instance', 'team'],
      requires: { capabilities: { all: ['kv'] } },
    })
    const states = resolveTeamFeatureStates({
      definitions: [capabilityFeature],
      cells: [{ id: 'cell-a', capabilities: null }],
      teamOverrides: { capabilityFeature: true },
    })
    expect(states.capabilityFeature).toMatchObject({
      status: 'unavailable',
      reason: { code: 'capability_unknown' },
      overridden: true,
    })
  })

  it('keeps beta and labs features opt-in per team even when the instance ceiling is enabled', () => {
    const beta = definition({
      id: 'betaFeature',
      stage: 'beta',
      default: false,
      scopes: ['instance', 'team'],
    })
    const definitions = [beta]
    const enabledCeiling = {
      definitions,
      cells: [capableCell],
      overrides: { betaFeature: true },
    }
    expect(resolveTeamFeatureStates(enabledCeiling).betaFeature).toMatchObject({
      status: 'off',
      overridden: false,
    })
    expect(
      resolveTeamFeatureStates({ ...enabledCeiling, teamOverrides: { betaFeature: true } })
        .betaFeature
    ).toMatchObject({ status: 'on', overridden: true })
  })

  it('blocks a team feature when a team-scoped dependency is off for that team', () => {
    const dependency = definition({ id: 'dependency', scopes: ['instance', 'team'] })
    const target = definition({
      id: 'target',
      scopes: ['instance', 'team'],
      dependsOn: ['dependency'],
    })
    const states = resolveTeamFeatureStates({
      definitions: [target, dependency],
      cells: [capableCell],
      teamOverrides: { dependency: false },
    })
    expect(states.dependency).toMatchObject({ status: 'off', overridden: true })
    expect(states.target).toEqual({
      status: 'unavailable',
      reason: { code: 'dependency_off', featureIds: ['dependency'] },
      overridden: false,
      default: true,
      stage: 'stable',
    })
  })

  it('keeps an explicit team off state ahead of dependency evaluation', () => {
    const dependency = definition({ id: 'dependency', scopes: ['instance', 'team'] })
    const target = definition({
      id: 'target',
      scopes: ['instance', 'team'],
      dependsOn: ['dependency'],
    })
    const states = resolveTeamFeatureStates({
      definitions: [target, dependency],
      cells: [capableCell],
      teamOverrides: { dependency: false, target: false },
    })
    expect(states.target).toMatchObject({ status: 'off', overridden: true })
    expect(states.target?.reason).toBeUndefined()
  })

  it('propagates team dependency blocks through transitive chains in dependency order', () => {
    const root = definition({ id: 'root', scopes: ['instance', 'team'] })
    const middle = definition({
      id: 'middle',
      scopes: ['instance', 'team'],
      dependsOn: ['root'],
    })
    const leaf = definition({
      id: 'leaf',
      scopes: ['instance', 'team'],
      dependsOn: ['middle'],
    })
    const states = resolveTeamFeatureStates({
      definitions: [leaf, middle, root],
      cells: [capableCell],
      teamOverrides: { root: false },
    })
    expect(states.middle).toMatchObject({
      status: 'unavailable',
      reason: { code: 'dependency_off', featureIds: ['root'] },
    })
    expect(states.leaf).toMatchObject({
      status: 'unavailable',
      reason: { code: 'dependency_off', featureIds: ['middle'] },
    })
  })

  it('propagates team dependency blocks through instance-only intermediaries', () => {
    const root = definition({ id: 'root', scopes: ['instance', 'team'] })
    const middle = definition({ id: 'middle', dependsOn: ['root'] })
    const leaf = definition({
      id: 'leaf',
      scopes: ['instance', 'team'],
      dependsOn: ['middle'],
    })
    const states = resolveTeamFeatureStates({
      definitions: [leaf, middle, root],
      cells: [capableCell],
      teamOverrides: { root: false },
    })
    expect(states.leaf).toMatchObject({
      status: 'unavailable',
      reason: { code: 'dependency_off', featureIds: ['middle'] },
    })
    expect(states.middle).toBeUndefined()
  })

  it('does not let team rows weaken an instance-only dependency', () => {
    const dependency = definition({ id: 'dependency' })
    const target = definition({
      id: 'target',
      scopes: ['instance', 'team'],
      dependsOn: ['dependency'],
    })
    const states = resolveTeamFeatureStates({
      definitions: [target, dependency],
      cells: [capableCell],
      teamOverrides: { dependency: false },
    })
    expect(states.target).toMatchObject({ status: 'on' })
    expect(states.dependency).toBeUndefined()
  })
})

describe('feature definition validation', () => {
  it('rejects duplicate feature ids', () => {
    expect(() =>
      validateFeatureDefinitions([definition({ id: 'a' }), definition({ id: 'a' })])
    ).toThrow(OfFeatureRegistryError)
    expect(() =>
      validateFeatureDefinitions([definition({ id: 'a' }), definition({ id: 'a' })])
    ).toThrow(/duplicate feature id: a/)
  })

  it('rejects beta and labs features that default on', () => {
    for (const stage of ['beta', 'labs'] as const) {
      expect(() => validateFeatureDefinitions([definition({ id: 'x', stage })])).toThrow(
        /beta and labs features cannot default to true/
      )
      expect(() =>
        validateFeatureDefinitions([definition({ id: 'x', stage, default: false })])
      ).not.toThrow()
    }
  })

  it('requires instance as the first scope because it is the ceiling', () => {
    expect(() =>
      validateFeatureDefinitions([definition({ id: 'x', scopes: ['team', 'instance'] })])
    ).toThrow(/instance must be the first scope/)
    expect(() =>
      validateFeatureDefinitions([definition({ id: 'x', scopes: ['instance', 'team'] })])
    ).not.toThrow()
  })

  it('rejects unknown dependency ids', () => {
    expect(() =>
      validateFeatureDefinitions([definition({ id: 'x', dependsOn: ['missing'] })])
    ).toThrow(/unknown dependsOn feature missing/)
  })

  it('rejects unknown capability keys in all and any requirements', () => {
    expect(() =>
      validateFeatureDefinitions([
        definition({
          id: 'x',
          requires: { capabilities: { all: ['notACapability' as never] } },
        }),
      ])
    ).toThrow(/unknown capability key notACapability/)
    expect(() =>
      validateFeatureDefinitions([
        definition({
          id: 'x',
          requires: { capabilities: { any: ['notACapability' as never] } },
        }),
      ])
    ).toThrow(/unknown capability key notACapability/)
  })

  it('rejects direct and indirect dependency cycles with the exact cycle path', () => {
    expect(() => validateFeatureDefinitions([definition({ id: 'x', dependsOn: ['x'] })])).toThrow(
      'feature dependency cycle: x -> x'
    )
    expect(() =>
      validateFeatureDefinitions([
        definition({ id: 'a', dependsOn: ['b'] }),
        definition({ id: 'b', dependsOn: ['c'] }),
        definition({ id: 'c', dependsOn: ['a'] }),
      ])
    ).toThrow('feature dependency cycle: a -> b -> c -> a')
  })

  it('rejects malformed required objects and arrays as registry errors', () => {
    const registryErrorMessage = (validate: () => void): string => {
      try {
        validate()
      } catch (error) {
        expect(error).toBeInstanceOf(OfFeatureRegistryError)
        return (error as Error).message
      }
      throw new Error('expected feature registry validation to fail')
    }

    const { dependsOn: _dependsOn, ...missingDependsOn } = definition({ id: 'x' })
    expect(
      registryErrorMessage(() =>
        validateFeatureDefinitions([missingDependsOn as OfFeatureDefinition])
      )
    ).toMatch(/feature x: dependsOn must be an array/)

    const { navItems: _navItems, ...malformedOwnership } = definition({ id: 'x' }).owns
    expect(
      registryErrorMessage(() =>
        validateFeatureDefinitions([
          definition({ id: 'x', owns: malformedOwnership as OfFeatureDefinition['owns'] }),
        ])
      )
    ).toMatch(/feature x: owns.navItems must be an array/)

    expect(
      registryErrorMessage(() =>
        validateFeatureDefinitions([
          definition({
            id: 'x',
            requires: { capabilities: [] as never },
          }),
        ])
      )
    ).toMatch(/feature x: requires.capabilities must be an object/)
  })
})

describe('extension-declared features', () => {
  const extensionSource = {
    id: 'usage',
    displayName: 'Usage Insights',
    features: [
      {
        id: 'reports',
        stage: 'beta' as const,
        name: { en: 'Usage reports', 'zh-CN': '使用报告' },
        description: { en: 'Scheduled usage reports.', 'zh-CN': '定时使用报告。' },
        navItems: ['usage-reports'],
        consoleRoutes: ['/ext/usage/reports'],
      },
    ],
  }
  const extensionDefinitions = extensionFeatureDefinitions([extensionSource])
  const featureId = extensionFeatureId('usage', 'reports')

  function availability(overrides: Partial<OfExtensionAvailability> = {}) {
    return [{ id: 'usage', status: 'healthy' as const, statusReason: null, ...overrides }]
  }

  it('namespaces manifest feature ids and defaults them off', () => {
    expect(featureId).toBe('ext.usage.reports')
    expect(extensionDefinitions.map((definition) => definition.id)).toEqual([featureId])
    expect(extensionDefinitions[0]).toMatchObject({
      stage: 'beta',
      default: false,
      scopes: ['instance'],
      owns: { navItems: ['usage-reports'], consoleRoutes: ['/ext/usage/reports'] },
    })
    const states = resolveFeatureStates({
      definitions: extensionDefinitions,
      extensions: availability(),
      cells: [capableCell],
    })
    expect(states[featureId]).toMatchObject({
      status: 'off',
      overridden: false,
      default: false,
      stage: 'beta',
      extension: {
        id: 'usage',
        displayName: 'Usage Insights',
        status: 'healthy',
        statusReason: null,
        name: { en: 'Usage reports', 'zh-CN': '使用报告' },
      },
    })
  })

  it('enables registered healthy and degraded extensions while surfacing the degraded reason', () => {
    const healthy = resolveFeatureStates({
      definitions: extensionDefinitions,
      overrides: { [featureId]: true },
      extensions: availability(),
      cells: [capableCell],
    })[featureId]!
    expect(healthy).toMatchObject({ status: 'on', overridden: true })
    expect(healthy.reason).toBeUndefined()

    const degraded = resolveFeatureStates({
      definitions: extensionDefinitions,
      overrides: { [featureId]: true },
      extensions: availability({ status: 'degraded', statusReason: 'one replica is behind' }),
      cells: [capableCell],
    })[featureId]!
    expect(degraded).toMatchObject({
      status: 'on',
      extension: {
        status: 'degraded',
        statusReason: 'one replica is behind',
      },
    })
  })

  it('marks enabled features unavailable when the extension is offline, unhealthy or unregistered', () => {
    for (const status of ['offline', 'unhealthy'] as const) {
      const state = resolveFeatureStates({
        definitions: extensionDefinitions,
        overrides: { [featureId]: true },
        extensions: availability({ status, statusReason: `${status} reason` }),
        cells: [capableCell],
      })[featureId]!
      expect(state, status).toMatchObject({
        status: 'unavailable',
        reason: { code: 'extension_missing' },
        extension: { status, statusReason: `${status} reason` },
      })
    }

    const unregistered = resolveFeatureStates({
      definitions: extensionDefinitions,
      overrides: { [featureId]: true },
      extensions: [],
      cells: [capableCell],
    })[featureId]!
    expect(unregistered).toMatchObject({
      status: 'unavailable',
      reason: { code: 'extension_missing' },
      extension: { status: 'unregistered', statusReason: null },
    })
  })

  it('normalizes a source already carrying the full extension prefix', () => {
    const definitions = extensionFeatureDefinitions([
      {
        ...extensionSource,
        features: [{ ...extensionSource.features[0]!, id: featureId }],
      },
    ])
    expect(definitions.map((definition) => definition.id)).toEqual([featureId])
  })

  it('keeps overrides for unknown extension features and restores them on reinstall', () => {
    const overrides = { [featureId]: true, 'ext.removed.feature': true }
    const beforeInstall = resolveFeatureStates({
      definitions: OF_FEATURE_DEFINITIONS,
      overrides,
      extensions: availability(),
      cells: [capableCell],
    })
    expect(beforeInstall[featureId]).toBeUndefined()
    expect(beforeInstall['ext.removed.feature']).toBeUndefined()

    const unregistered = resolveFeatureStates({
      definitions: extensionDefinitions,
      overrides,
      extensions: [],
      cells: [capableCell],
    })
    expect(unregistered[featureId]).toMatchObject({
      status: 'unavailable',
      overridden: true,
      reason: { code: 'extension_missing' },
    })

    const reinstalled = resolveFeatureStates({
      definitions: extensionDefinitions,
      overrides,
      extensions: availability(),
      cells: [capableCell],
    })
    expect(reinstalled[featureId]).toMatchObject({ status: 'on', overridden: true })
  })

  it('rejects namespaces, stages and routes that would escape the extension contract', () => {
    const base = extensionDefinitions[0]!
    expect(() =>
      validateFeatureDefinitions([
        { ...base, id: 'apps', extension: { ...base.extension!, extensionId: 'usage' } },
      ])
    ).toThrow(/extension feature id must start with ext\.usage\./)
    expect(() =>
      validateFeatureDefinitions([
        {
          ...base,
          id: 'ext.other.reports',
          extension: { ...base.extension!, extensionId: 'usage' },
        },
      ])
    ).toThrow(/extension feature id must start with ext\.usage\./)
    expect(() =>
      validateFeatureDefinitions([{ ...base, stage: 'stable', default: false }])
    ).toThrow(/extension features must be beta or labs/)
    expect(() => validateFeatureDefinitions([{ ...base, default: true }])).toThrow(
      /beta and labs features cannot default to true/
    )
    expect(() =>
      validateFeatureDefinitions([
        {
          ...base,
          owns: { ...base.owns, consoleRoutes: ['/apps/escape'] },
        },
      ])
    ).toThrow(/console route \/apps\/escape must live under \/ext\/usage\//)
  })
})
