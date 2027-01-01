import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, onMounted, reactive, ref } from 'vue'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import TeamFeatures from '~/components/TeamFeatures.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiBanner from '~/components/ui/Banner.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import UiSkeleton from '~/components/ui/Skeleton.vue'
import UiSwitch from '~/components/ui/Switch.vue'

vi.stubGlobal('ref', ref)
vi.stubGlobal('reactive', reactive)
vi.stubGlobal('computed', computed)
vi.stubGlobal('onMounted', onMounted)

const { api, toastOk, toastErr, featuresRefresh } = vi.hoisted(() => ({
  api: vi.fn(),
  toastOk: vi.fn(),
  toastErr: vi.fn(),
  featuresRefresh: vi.fn(async () => undefined),
}))
vi.stubGlobal('consoleApi', api)
vi.stubGlobal('useToasts', () => ({ ok: toastOk, err: toastErr }))
vi.mock('~/composables/useFeatures', () => ({
  useFeatures: () => ({ refresh: featuresRefresh }),
}))

const global = {
  components: { UiBadge, UiBanner, UiButton, UiIcon, UiSkeleton, UiSwitch },
  stubs: { teleport: true },
}

type FeatureStatusValue = 'on' | 'off' | 'unavailable'
interface TeamFeature {
  id: string
  status: FeatureStatusValue
  overridden: boolean
  default: boolean
  stage: 'stable'
  revision: number
  instance: { status: FeatureStatusValue; overridden: boolean; revision: number }
}

function feature(id: string, overrides: Partial<TeamFeature> = {}): TeamFeature {
  return {
    id,
    status: 'on',
    overridden: false,
    default: true,
    stage: 'stable',
    revision: 0,
    instance: { status: 'on', overridden: false, revision: 0 },
    ...overrides,
  }
}

const ids = [
  'queues',
  'hyperdrive',
  'workflows',
  'durableObjects',
  'r2PublicAccess',
  'd1TimeTravel',
  'tcpIngress',
]
const initialFeatures = () => ids.map((id) => feature(id))

function mockFeatureApi() {
  const features = initialFeatures()
  api.mockImplementation(async (path: string, options?: { method?: string; body?: unknown }) => {
    if (path === '/api/v1/teams/team-1/features' && !options?.method) {
      return { features: structuredClone(features) }
    }
    if (path === '/api/v1/teams/team-1/features/queues/impact' && !options?.method) {
      return {
        feature: structuredClone(features[0]),
        impact: {
          message: 'Existing resources are not stopped by this override.',
          counts: { existingQueues: 2 },
        },
      }
    }
    if (path === '/api/v1/teams/team-1/features/queues' && options?.method === 'PUT') {
      const body = options.body as { enabled: boolean | null; revision: number }
      expect(body.revision).toBe(features[0]!.revision)
      const current = features[0]!
      if (body.enabled === null) {
        current.status = 'on'
        current.overridden = false
        current.revision = 0
      } else {
        current.status = body.enabled ? 'on' : 'off'
        current.overridden = true
        current.revision += 1
      }
      return {
        feature: structuredClone(current),
        ...(body.enabled === false
          ? {
              impact: {
                message: 'Existing resources are not stopped by this override.',
                counts: { existingQueues: 2 },
              },
            }
          : {}),
      }
    }
    throw new Error(`unexpected ${options?.method ?? 'GET'} ${path}`)
  })
  return features
}

async function mountComponent() {
  const wrapper = mount(TeamFeatures, { props: { team: 'team-1' }, global })
  await flushPromises()
  return wrapper
}

const button = (wrapper: ReturnType<typeof mount>, text: string) =>
  wrapper.findAll('button').find((candidate) => candidate.text().trim() === text)
const row = (wrapper: ReturnType<typeof mount>, id: string) =>
  wrapper.find(`[data-test="team-feature-row-${id}"]`)

beforeEach(() => {
  api.mockReset()
  toastOk.mockReset()
  toastErr.mockReset()
  featuresRefresh.mockClear()
})

describe('TeamFeatures', () => {
  it('shows a skeleton until the first answer, then lists the team-scoped primitives', async () => {
    mockFeatureApi()
    const wrapper = mount(TeamFeatures, { props: { team: 'team-1' }, global })
    expect(wrapper.find('.sk-stack').exists()).toBe(true)
    await flushPromises()

    expect(wrapper.find('.sk-stack').exists()).toBe(false)
    for (const id of ids) {
      expect(wrapper.find(`[data-test="team-feature-row-${id}"]`).exists()).toBe(true)
    }
    expect(wrapper.text()).toContain('Team features · team-1')
  })

  it('previews impact before disabling and writes the displayed revision', async () => {
    mockFeatureApi()
    const wrapper = await mountComponent()
    const queuesRow = row(wrapper, 'queues')!
    await queuesRow.get('button[role="switch"]').trigger('click')
    await flushPromises()

    expect(api).toHaveBeenCalledWith(
      '/api/v1/teams/team-1/features/queues/impact',
      expect.objectContaining({ timeout: 10000, retry: 0 })
    )
    expect(wrapper.text()).toContain('Existing queues')
    expect(wrapper.text()).toContain('2')

    await button(wrapper, 'Disable feature')!.trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/teams/team-1/features/queues', {
      method: 'PUT',
      body: { enabled: false, revision: 0 },
    })
    expect(featuresRefresh).toHaveBeenCalled()
    expect(row(wrapper, 'queues')!.text()).toContain('Off by team override')
    expect(wrapper.text()).toContain('Queues disabled for team-1')
  })

  it('enables a team-off feature and can reset the override', async () => {
    const features = mockFeatureApi()
    features[0] = {
      ...features[0]!,
      status: 'off',
      overridden: true,
      revision: 1,
    }
    const wrapper = await mountComponent()
    await row(wrapper, 'queues')!.get('button[role="switch"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/teams/team-1/features/queues', {
      method: 'PUT',
      body: { enabled: true, revision: 1 },
    })

    await button(wrapper, 'Reset to default')!.trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/teams/team-1/features/queues', {
      method: 'PUT',
      body: { enabled: null, revision: 2 },
    })
  })

  it('locks the switch while the instance ceiling is off but still allows reset', async () => {
    const features = mockFeatureApi()
    features[0] = {
      ...features[0]!,
      status: 'off',
      overridden: true,
      revision: 1,
      instance: { status: 'off', overridden: true, revision: 1 },
    }
    const wrapper = await mountComponent()
    const queuesRow = row(wrapper, 'queues')!
    expect(queuesRow.get('button[role="switch"]').attributes('disabled')).toBeDefined()
    expect(queuesRow.text()).toContain('Off at the instance')
    expect(button(wrapper, 'Reset to default')!.attributes('disabled')).toBeUndefined()
  })

  it('keeps the current rows visible when a refresh fails', async () => {
    mockFeatureApi()
    const wrapper = await mountComponent()
    expect(wrapper.text()).toContain('queues')

    api.mockRejectedValueOnce(new Error('team features unavailable'))
    await button(wrapper, 'Refresh')!.trigger('click')
    await flushPromises()

    expect(wrapper.get('[role="alert"]').text()).toContain('team features unavailable')
    expect(wrapper.find('[data-test="team-feature-row-queues"]').exists()).toBe(true)
    expect(wrapper.find('.sk-stack').exists()).toBe(false)
  })

  it('is mounted from the member workspace with the shared step-up dialog', () => {
    const workspace = readFileSync(join(process.cwd(), 'app/pages/workspace.vue'), 'utf8')
    expect(workspace).toContain('<TeamFeatures')
    expect(workspace).toContain('<StepUpDialog')
    expect(workspace).toContain('<UiToasts')
  })
})
