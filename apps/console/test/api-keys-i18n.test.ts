import { flushPromises, mount } from '@vue/test-utils'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import I18nText from '~/components/I18nText.vue'
import SecurityApiKeys from '~/components/SecurityApiKeys.vue'
import ApiKeysPage from '~/pages/api-keys.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import { useAction } from '~/composables/useAction'
import { translate, useI18n } from '~/composables/useI18n'

const api = vi.fn()

const simpleSelect = { template: '<select><slot /></select>' }
const conditionalDialog = {
  props: ['open', 'label'],
  template: '<div v-if="open" :data-label="label"><slot name="title" /><slot /></div>',
}

beforeEach(() => {
  api.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    reactive,
    ref,
    watch,
    onMounted,
    consoleApi: api,
    useAction,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    definePageMeta: () => undefined,
    useTeamSelection: () => ({
      activeTeam: ref('team-1'),
      teams: ref([{ teamId: 'team-1', name: 'Team One' }]),
      resolving: ref(false),
      refresh: vi.fn(),
    }),
    useLazyAsyncData: () => ({
      data: ref({ keys: [] }),
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(),
    }),
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => {
  useI18n().setLocale('en')
  vi.unstubAllGlobals()
})

function mountApiKeysPage(keys: unknown[] = []) {
  vi.stubGlobal('useLazyAsyncData', () => ({
    data: ref({ keys }),
    pending: ref(false),
    error: ref(null),
    refresh: vi.fn(),
  }))
  return mount(ApiKeysPage, {
    global: {
      components: {
        I18nText,
        UiButton,
        UiIcon,
        UiSelect: simpleSelect,
        UiDialog: conditionalDialog,
      },
    },
  })
}

const button = (wrapper: ReturnType<typeof mount>, text: string) =>
  wrapper.findAll('button').find((candidate) => candidate.text() === text)

describe('admin API keys localization', () => {
  it('renders the page, permission picker and validation in the active locale', async () => {
    useI18n().setLocale('zh-CN')
    const wrapper = mountApiKeysPage()

    expect(wrapper.get('.pg-head').text()).toContain(translate('zh-CN', 'adminApiKeys.eyebrow'))
    expect(wrapper.get('.pg-head').text()).toContain(translate('zh-CN', 'adminApiKeys.title'))
    const description = translate('zh-CN', 'adminApiKeys.description')
      .replace('{workersScope}', 'workers:write')
      .replace('{containersScope}', 'containers:write')
      .replace('{deployHook}', 'POST …/deploy-hook?env=…&build=…&cache=…')
    const compact = (value: string) => value.replace(/\s+/g, ' ')
    expect(compact(wrapper.get('.pg-head').text())).toContain(description)
    expect(wrapper.get('.pg-head .mono').text()).toBe('workers:write')
    expect(wrapper.text()).toContain(translate('zh-CN', 'adminApiKeys.cloudflareDns'))
    expect(wrapper.text()).toContain(translate('zh-CN', 'adminApiKeys.empty'))

    const create = button(wrapper, translate('zh-CN', 'apiKeys.create'))
    expect(create).toBeDefined()
    await create!.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain(translate('zh-CN', 'adminApiKeys.new'))
    expect(wrapper.text()).toContain(translate('zh-CN', 'adminApiKeys.resource'))
    expect(wrapper.text()).toContain(translate('zh-CN', 'adminApiKeys.permission.none'))
    const permissionAria = translate('zh-CN', 'adminApiKeys.permissionAria', {
      resource: 'workers',
    })
    expect(wrapper.find(`select[aria-label="${permissionAria}"]`).exists()).toBe(true)

    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain(translate('zh-CN', 'adminApiKeys.validation.labelRequired'))
    expect(wrapper.text()).toContain(
      translate('zh-CN', 'adminApiKeys.validation.permissionRequired')
    )
  })

  it('renders the revoke confirmation in the active locale', async () => {
    useI18n().setLocale('zh-CN')
    const wrapper = mountApiKeysPage([
      {
        id: 'k1',
        label: 'ci-key',
        scopes: ['workers:read'],
        createdAt: '2026-01-01T00:00:00Z',
        expiresAt: null,
        revokedAt: null,
        lastUsedAt: null,
      },
    ])

    const revoke = button(wrapper, translate('zh-CN', 'apiKeys.revoke'))
    expect(revoke).toBeDefined()
    await revoke!.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain(
      translate('zh-CN', 'adminApiKeys.revokeTitle', { label: 'ci-key' })
    )
    expect(wrapper.find('[data-label]').attributes('data-label')).toBe(
      translate('zh-CN', 'adminApiKeys.revokeDialogLabel')
    )
    expect(wrapper.text()).toContain(translate('zh-CN', 'adminApiKeys.revokeBody'))
    expect(wrapper.text()).toContain(translate('zh-CN', 'adminApiKeys.revokeKey'))
  })
})

describe('member API keys localization', () => {
  it('localizes restriction group labels and validation hints', async () => {
    api.mockImplementation(async (path: string) => {
      if (path === '/api/v1/auth/member-api-keys') {
        return {
          keys: [],
          policy: { enabled: true, maxExpiryDays: 90, maxKeysPerMember: 5 },
          requiresPassword: false,
          availableScopes: ['workers:read'],
        }
      }
      if (path === '/api/v1/identity/workers') {
        return { teams: [{ teamId: 'team-1', role: 'owner' }] }
      }
      throw new Error(path)
    })
    useI18n().setLocale('zh-CN')
    const wrapper = mount(SecurityApiKeys, {
      global: {
        components: {
          UiButton,
        },
      },
    })
    await flushPromises()

    const restrictionBoxes = wrapper
      .findAll('.key-limits input[type="checkbox"]')
      .filter((input) => input.attributes('type') === 'checkbox')
    await restrictionBoxes[0]!.setValue(true)
    await restrictionBoxes[1]!.setValue(true)
    await flushPromises()

    expect(
      wrapper.find(`[aria-label="${translate('zh-CN', 'apiKeys.allowedTeams')}"]`).exists()
    ).toBe(true)
    expect(
      wrapper.find(`[aria-label="${translate('zh-CN', 'apiKeys.allowedScopes')}"]`).exists()
    ).toBe(true)
    expect(wrapper.text()).toContain(translate('zh-CN', 'apiKeys.hint.scopes'))
  })
})
