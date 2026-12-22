import { describe, expect, it } from 'vitest'
import {
  OF_FEATURE_DEFINITIONS,
  validateFeatureDefinitions,
  type OfFeatureDefinition,
} from './features.js'

const definition = (
  id: string,
  ownership: Partial<OfFeatureDefinition['owns']> = {}
): OfFeatureDefinition => ({
  id,
  stage: 'stable',
  default: true,
  scopes: ['instance'],
  dependsOn: [],
  requires: {},
  owns: {
    navItems: [],
    consoleRoutes: [],
    apiRoutes: [],
    backgroundJobs: [],
    mcpTools: [],
    ...ownership,
  },
})

describe('validateFeatureDefinitions ownership uniqueness', () => {
  it('rejects an API route owned by two features', () => {
    expect(() =>
      validateFeatureDefinitions([
        definition('one', { apiRoutes: ['GET /api/v1/example'] }),
        definition('two', { apiRoutes: ['GET /api/v1/example'] }),
      ])
    ).toThrow('API route GET /api/v1/example is owned by both one and two')
  })

  it('rejects a background job owned by two features', () => {
    expect(() =>
      validateFeatureDefinitions([
        definition('one', { backgroundJobs: [{ id: 'job', whenOff: 'pause' }] }),
        definition('two', { backgroundJobs: [{ id: 'job', whenOff: 'continue' }] }),
      ])
    ).toThrow('background job job is owned by both one and two')
  })

  it('rejects an MCP tool owned by two features', () => {
    expect(() =>
      validateFeatureDefinitions([
        definition('one', { mcpTools: ['execute'] }),
        definition('two', { mcpTools: ['execute'] }),
      ])
    ).toThrow('MCP tool execute is owned by both one and two')
  })

  it('keeps team traffic analytics in the analytics feature inventory', () => {
    const analytics = OF_FEATURE_DEFINITIONS.find((feature) => feature.id === 'analytics')
    expect(analytics?.owns.apiRoutes).toEqual(
      expect.arrayContaining([
        'GET /api/v1/teams/:teamId/analytics',
        'GET /api/v1/teams/:teamId/analytics/settings',
        'PUT /api/v1/teams/:teamId/analytics/settings',
      ])
    )
  })
})
