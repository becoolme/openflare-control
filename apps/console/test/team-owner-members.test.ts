import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, onMounted, ref } from 'vue'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import TeamOwnerMembers from '~/components/TeamOwnerMembers.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiBanner from '~/components/ui/Banner.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import UiSkeleton from '~/components/ui/Skeleton.vue'

vi.stubGlobal('ref', ref)
vi.stubGlobal('onMounted', onMounted)
const api = vi.fn()
vi.stubGlobal('consoleApi', api)

const UiSelect = defineComponent({
  props: { modelValue: { type: null, default: undefined } },
  emits: ['update:modelValue'],
  setup(props, { emit, slots, attrs }) {
    return () =>
      h(
        'select',
        {
          ...attrs,
          value: props.modelValue,
          onChange: (event: Event) =>
            emit('update:modelValue', (event.target as HTMLSelectElement).value),
        },
        slots.default?.()
      )
  },
})
const global = {
  components: { UiBadge, UiBanner, UiButton, UiIcon, UiSkeleton, UiSelect },
}

type Member = { login: string; role: 'viewer' | 'deployer' | 'owner'; revokedAt: string | null }
const initialMembers: Member[] = [
  { login: 'alice', role: 'viewer', revokedAt: null },
  { login: 'owner-one', role: 'owner', revokedAt: null },
]

function mockMembershipApi() {
  const members = structuredClone(initialMembers)
  api.mockImplementation(async (path: string, options?: { method?: string; body?: unknown }) => {
    if (path === '/api/v1/teams/team-1/members' && !options?.method) return { members }
    if (path === '/api/v1/teams/team-1/members/alice' && options?.method === 'PUT') {
      const body = options.body as { role: Member['role'] }
      members.find((member) => member.login === 'alice')!.role = body.role
      return { role: body.role }
    }
    if (path === '/api/v1/teams/team-1/members/alice' && options?.method === 'DELETE') {
      members.splice(
        members.findIndex((member) => member.login === 'alice'),
        1
      )
      return { removed: true }
    }
    throw new Error(`unexpected ${options?.method ?? 'GET'} ${path}`)
  })
  return members
}

const button = (wrapper: ReturnType<typeof mount>, text: string) =>
  wrapper.findAll('button').find((candidate) => candidate.text().trim() === text)

beforeEach(() => {
  api.mockReset()
})
afterEach(() => {
  document.body.innerHTML = ''
})

describe('TeamOwnerMembers', () => {
  it('shows a skeleton until the first membership answer, then assigns the owner role', async () => {
    mockMembershipApi()
    const wrapper = mount(TeamOwnerMembers, { props: { team: 'team-1' }, global })
    expect(wrapper.find('.sk-stack').exists()).toBe(true)
    await flushPromises()

    expect(wrapper.find('.sk-stack').exists()).toBe(false)
    expect(wrapper.text()).toContain('alice')
    expect(wrapper.text()).toContain('owner-one')
    expect(wrapper.text()).toContain('owner')

    await button(wrapper, 'Edit')!.trigger('click')
    await wrapper.get('select').setValue('owner')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(api).toHaveBeenCalledWith('/api/v1/teams/team-1/members/alice', {
      method: 'PUT',
      body: { role: 'owner' },
    })
    expect(wrapper.text()).toContain('Saved alice as owner in team-1.')
    expect(
      api.mock.calls.filter(
        ([path, options]) =>
          path === '/api/v1/teams/team-1/members' &&
          !(options as { method?: string } | undefined)?.method
      )
    ).toHaveLength(2)
  })

  it('removes a membership only after the inline confirmation', async () => {
    mockMembershipApi()
    const wrapper = mount(TeamOwnerMembers, { props: { team: 'team-1' }, global })
    await flushPromises()

    await button(wrapper, 'Remove')!.trigger('click')
    expect(
      api.mock.calls.some(([, options]) => (options as { method?: string })?.method === 'DELETE')
    ).toBe(false)
    await button(wrapper, 'Confirm remove')!.trigger('click')
    await flushPromises()

    expect(api).toHaveBeenCalledWith('/api/v1/teams/team-1/members/alice', { method: 'DELETE' })
    expect(wrapper.text()).toContain('Removed alice from team-1.')
    expect(wrapper.get('.tbl').text()).not.toContain('alice')
  })

  it('keeps the current rows visible when a refresh fails', async () => {
    mockMembershipApi()
    const wrapper = mount(TeamOwnerMembers, { props: { team: 'team-1' }, global })
    await flushPromises()
    expect(wrapper.text()).toContain('alice')

    api.mockRejectedValueOnce(new Error('membership list unavailable'))
    await button(wrapper, 'Refresh')!.trigger('click')
    await flushPromises()

    expect(wrapper.get('[role="alert"]').text()).toContain('membership list unavailable')
    expect(wrapper.text()).toContain('alice')
    expect(wrapper.find('.sk-stack').exists()).toBe(false)
  })

  it('is mounted from the member workspace only for teams owned by the member', () => {
    const workspace = readFileSync(join(process.cwd(), 'app/pages/workspace.vue'), 'utf8')
    expect(workspace).toContain("team.role === 'owner'")
    expect(workspace).toContain('<TeamOwnerMembers')
  })
})
