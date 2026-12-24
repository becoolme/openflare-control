import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, defineComponent, h, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import GitSourcePicker from '~/components/GitSourcePicker.vue'

const api = vi.fn()

const UiButton = defineComponent({
  inheritAttrs: false,
  setup(_props, { attrs, slots }) {
    return () => h('button', { ...attrs, type: 'button' }, slots.default?.())
  },
})
const global = { components: { UiButton } }

type Repo = { id: number; name: string; defaultBranch: string; pushedAt?: string | null }

function repo(id: number, name: string, pushedAt?: string | null): Repo {
  return { id, name, defaultBranch: 'main', pushedAt }
}

/** Serve repository pages and one `main` branch for every repository. */
function serve(pages: Repo[][]) {
  api.mockImplementation(async (path: string) => {
    const url = new URL(String(path), 'http://console.test')
    if (url.searchParams.has('repositoryId')) {
      return { branches: [{ name: 'main', sha: 'a'.repeat(40) }], nextPage: null }
    }
    const page = Number(url.searchParams.get('page') ?? '1')
    return {
      repositories: pages[page - 1] ?? [],
      nextPage: page < pages.length ? page + 1 : null,
    }
  })
}

const repoCalls = () =>
  api.mock.calls.map(([path]) => String(path)).filter((path) => !path.includes('repositoryId='))

function mountPicker(installationId = '123') {
  return mount(GitSourcePicker, { props: { installationId }, global, attachTo: document.body })
}

const optionNames = (wrapper: ReturnType<typeof mountPicker>) =>
  wrapper.findAll('[role="option"]').map((option) => option.attributes('data-repository'))

beforeEach(() => {
  api.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    nextTick,
    onBeforeUnmount,
    consoleApi: api,
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('GitSourcePicker repository combobox', () => {
  it('loads every catalog page on its own and has no load-repositories button', async () => {
    serve([[repo(1, 'acme/one')], [repo(2, 'acme/two')], [repo(3, 'acme/three')]])
    const wrapper = mountPicker()
    await flushPromises()

    expect(repoCalls()).toEqual([
      '/api/v1/git-deploy/installations/123/catalog?page=1',
      '/api/v1/git-deploy/installations/123/catalog?page=2',
      '/api/v1/git-deploy/installations/123/catalog?page=3',
    ])
    expect(wrapper.text()).not.toContain('Load repositories')
    expect(wrapper.findAll('button')).toHaveLength(0)
    expect(wrapper.find('[data-git-more-repositories]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('shows the most recently pushed repositories while the search is empty', async () => {
    serve([
      [
        repo(1, 'acme/stale', '2025-01-01T00:00:00Z'),
        repo(2, 'acme/fresh', '2026-12-01T00:00:00Z'),
        repo(3, 'acme/unknown', null),
        repo(4, 'acme/middle', '2026-06-01T00:00:00Z'),
        ...Array.from({ length: 8 }, (_, i) =>
          repo(10 + i, `acme/old-${i}`, '2024-01-01T00:00:00Z')
        ),
      ],
    ])
    const wrapper = mountPicker()
    await flushPromises()
    const input = wrapper.get('input[role="combobox"]')
    expect(input.attributes('aria-expanded')).toBe('false')

    await input.trigger('focus')
    expect(input.attributes('aria-expanded')).toBe('true')
    expect(wrapper.text()).toContain('Recently updated')
    const names = optionNames(wrapper)
    expect(names).toHaveLength(8)
    expect(names.slice(0, 3)).toEqual(['acme/fresh', 'acme/middle', 'acme/stale'])
    expect(names).not.toContain('acme/unknown')
    wrapper.unmount()
  })

  it('filters by name, ranks name prefixes first and reports no matches', async () => {
    serve([
      [
        repo(1, 'acme/web-site', '2026-12-01T00:00:00Z'),
        repo(2, 'acme/site', '2026-01-01T00:00:00Z'),
        repo(3, 'acme/docs', '2026-11-01T00:00:00Z'),
      ],
    ])
    const wrapper = mountPicker()
    await flushPromises()
    const input = wrapper.get('input[role="combobox"]')
    await input.trigger('focus')

    await input.setValue('SITE')
    expect(optionNames(wrapper)).toEqual(['acme/site', 'acme/web-site'])
    expect(wrapper.text()).not.toContain('Recently updated')

    await input.setValue('nothing-like-this')
    expect(optionNames(wrapper)).toEqual([])
    expect(wrapper.text()).toContain('No matches.')
    wrapper.unmount()
  })

  it('selects a repository with the keyboard and emits the source once its branch loads', async () => {
    serve([
      [repo(1, 'acme/api', '2026-12-01T00:00:00Z'), repo(2, 'acme/web', '2026-11-01T00:00:00Z')],
    ])
    const wrapper = mountPicker()
    await flushPromises()
    const input = wrapper.get('input[role="combobox"]')
    await input.trigger('focus')
    await input.setValue('acme')
    await input.trigger('keydown', { key: 'ArrowDown' })
    expect(input.attributes('aria-activedescendant')).toMatch(/-opt-1$/)
    await input.trigger('keydown', { key: 'Enter' })
    await flushPromises()

    expect((input.element as HTMLInputElement).value).toBe('acme/web')
    expect(input.attributes('aria-expanded')).toBe('false')
    expect(api.mock.calls.some(([path]) => String(path).endsWith('&repositoryId=2'))).toBe(true)
    expect(wrapper.emitted('select')!.at(-1)).toEqual([
      { repository: 'acme/web', branch: 'main', commitSha: 'a'.repeat(40) },
    ])

    // Editing the text away from the chosen name clears the selection.
    await input.setValue('acme/we')
    await flushPromises()
    expect(wrapper.emitted('select')!.at(-1)).toEqual([null])
    expect(wrapper.find('select').exists()).toBe(false)

    // Escape restores nothing when no repository is chosen and closes the list.
    await input.trigger('keydown', { key: 'Escape' })
    expect(input.attributes('aria-expanded')).toBe('false')
    wrapper.unmount()
  })

  it('stops after the automatic page budget and loads further pages on request', async () => {
    const pages = Array.from({ length: 12 }, (_, i) => [repo(i + 1, `acme/repo-${i + 1}`)])
    serve(pages)
    const wrapper = mountPicker()
    await flushPromises()
    expect(repoCalls()).toHaveLength(10)

    await wrapper.get('input[role="combobox"]').trigger('focus')
    const more = wrapper.get('[data-git-more-repositories]')
    expect(more.text()).toContain('Showing the first 10 repositories')
    await more.trigger('click')
    await flushPromises()
    expect(repoCalls()).toHaveLength(11)
    expect(repoCalls().at(-1)).toBe('/api/v1/git-deploy/installations/123/catalog?page=11')
    wrapper.unmount()
  })

  it('reloads repositories when the account changes', async () => {
    serve([[repo(1, 'acme/one')]])
    const wrapper = mountPicker('123')
    await flushPromises()
    await wrapper.setProps({ installationId: '456' })
    await flushPromises()

    expect(repoCalls().at(-1)).toBe('/api/v1/git-deploy/installations/456/catalog?page=1')
    expect(wrapper.emitted('select')!.at(-1)).toEqual([null])
    wrapper.unmount()
  })
})
