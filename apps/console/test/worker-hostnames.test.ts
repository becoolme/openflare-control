import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { defineComponent, h } from 'vue'
import WorkerHostnames from '~/components/WorkerHostnames.vue'
import Badge from '~/components/ui/Badge.vue'
import Button from '~/components/ui/Button.vue'
import Icon from '~/components/ui/Icon.vue'
import IconButton from '~/components/ui/IconButton.vue'
import {
  canonicalHostname,
  hasObviousHostnameInputError,
  hostnameTone,
  workerUrl,
} from '~/utils/hostnames'

/** Renders NuxtLink as a plain anchor so tests do not need a router. */
const NuxtLink = defineComponent({
  inheritAttrs: false,
  props: { to: { type: [String, Object], required: true } },
  setup(props, { slots, attrs }) {
    return () => h('a', { ...attrs, href: String(props.to), 'data-link': '' }, slots.default?.())
  },
})
const global = {
  components: {
    NuxtLink,
    UiBadge: Badge,
    UiButton: Button,
    UiIcon: Icon,
    UiIconButton: IconButton,
  },
}

const rows = [
  { hostname: 'demo.example.com', status: 'VERIFIED', kind: 'MANAGED' },
  { hostname: 'api.example.com', status: 'PENDING', kind: 'CUSTOM' },
]

function setup(props: Record<string, unknown> = {}) {
  return mount(WorkerHostnames, {
    props: { hostnames: rows, error: null, pending: false, draft: '', ...props },
    global,
  })
}

describe('hostname helpers', () => {
  it('maps the plane lifecycle onto badge tones — only VERIFIED routes', () => {
    expect(hostnameTone('VERIFIED')).toBe('ok')
    expect(hostnameTone('FAILED')).toBe('err')
    expect(hostnameTone('PENDING')).toBe('warn')
    expect(hostnameTone('anything-else')).toBe('neu')
  })

  it('builds the canonical worker URL with the https scheme', () => {
    expect(workerUrl('demo.example.com')).toBe('https://demo.example.com')
  })

  it('rejects only obviously invalid input and leaves canonical rules to the plane', () => {
    for (const invalid of [
      '',
      'not a hostname',
      'https://api.example.com',
      'api.example.com/path',
    ]) {
      expect(hasObviousHostnameInputError(invalid)).toBe(true)
    }
    for (const valid of [
      'api.example.com',
      'api.example.com.',
      'bücher.example',
      'API.EXAMPLE.COM',
    ]) {
      expect(hasObviousHostnameInputError(valid)).toBe(false)
    }
  })

  it('prefers the platform-managed hostname as canonical', () => {
    expect(canonicalHostname(rows)?.hostname).toBe('demo.example.com')
    expect(canonicalHostname([rows[1]!])).toBeNull()
    expect(canonicalHostname([{ ...rows[1]!, status: 'VERIFIED' }])?.hostname).toBe(
      'api.example.com'
    )
    expect(canonicalHostname([])).toBeNull()
  })
})

describe('WorkerHostnames', () => {
  it('renders each hostname as an https link with kind and status badges', () => {
    const w = setup()
    const links = w.findAll('tbody tr a')
    expect(links[0]!.attributes('href')).toBe('https://demo.example.com')
    expect(links).toHaveLength(1)
    expect(links[0]!.attributes('target')).toBe('_blank')
    expect(links[0]!.text()).toBe('demo.example.com')
    const badges = w.findAll('.badge')
    expect(badges.map((b) => b.text())).toEqual(['MANAGED', 'VERIFIED', 'CUSTOM', 'PENDING'])
    expect(badges[0]!.classes()).toContain('b-neu')
    expect(badges[1]!.classes()).toContain('b-ok')
    expect(badges[3]!.classes()).toContain('b-warn')
  })

  it('shows the empty state when no hostnames are attached', () => {
    const w = setup({ hostnames: [] })
    expect(w.text()).toContain('unreachable from the ingress')
    expect(w.findAll('tbody tr a')).toHaveLength(0)
  })

  it('emits copy with the hostname when the copy button is clicked', async () => {
    const w = setup()
    await w.get('[aria-label="Copy demo.example.com URL"]').trigger('click')
    expect(w.emitted('copy')).toEqual([['demo.example.com']])
  })

  it('emits remove with the hostname', async () => {
    const w = setup()
    const remove = w.findAll('button').find((b) => b.text() === 'Remove')!
    await remove.trigger('click')
    expect(w.emitted('remove')).toEqual([['api.example.com']])
  })

  it('emits add from the button and from enter, keeping the draft in the model', async () => {
    const w = setup({ draft: 'api.example.com' })
    const attach = w.findAll('button').find((b) => b.text() === 'Attach')!
    await attach.trigger('click')
    expect(w.emitted('add')).toHaveLength(1)
    await w.get('input').trigger('keydown.enter')
    expect(w.emitted('add')).toHaveLength(2)
  })

  it('writes input edits back into the draft model', async () => {
    const w = setup()
    await w.get('input').setValue('New.Example.com')
    expect(w.emitted('update:draft')).toEqual([['New.Example.com']])
  })

  it('disables mutation buttons while a mutation is pending', () => {
    const w = setup({ pending: true })
    const buttons = w.findAll('button').filter((b) => ['Remove', 'Attach'].includes(b.text()))
    expect(buttons.length).toBeGreaterThan(0)
    for (const b of buttons) expect(b.attributes('disabled')).toBeDefined()
  })

  it('shows the inline error inside the section and hides it when clear', () => {
    const conflicted = setup({ error: 'Hostname already claimed' })
    const alert = conflicted.get('[role="alert"]')
    expect(alert.text()).toBe('Hostname already claimed')
    expect(setup().find('[role="alert"]').exists()).toBe(false)
  })
})

describe('custom hostname DNS table', () => {
  const pending = {
    hostname: 'api.example.com',
    status: 'PENDING',
    kind: 'CUSTOM',
    verificationToken: 'tok-123',
    verificationExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
  }

  it('lists the TXT and CNAME records with copyable values and the actions', async () => {
    const wrapper = setup({ hostnames: [pending], defaultHostname: 'demo.example.com' })
    const cells = wrapper.findAll('.dns-tbl tbody tr').map((r) => r.text())
    expect(cells).toHaveLength(2)
    expect(cells[0]).toContain('TXT')
    expect(cells[0]).toContain('_openflare.api.example.com')
    expect(cells[0]).toContain('tok-123')
    expect(cells[1]).toContain('CNAME')
    expect(cells[1]).toContain('demo.example.com')
    expect(wrapper.text()).toContain('Awaiting DNS')
    const buttons = wrapper.findAll('.dns-actions button').map((b) => b.text())
    expect(buttons).toEqual(['Verify DNS', 'Refresh challenge'])
    await wrapper.findAll('.dns-actions button')[0]!.trigger('click')
    expect(wrapper.emitted('verify')![0]).toEqual(['api.example.com'])
  })

  it('flags an expired challenge', () => {
    const wrapper = setup({
      hostnames: [{ ...pending, verificationExpiresAt: new Date(Date.now() - 1000).toISOString() }],
    })
    expect(wrapper.text()).toContain('Challenge expired')
  })

  it('shows no DNS panel for verified or managed rows', () => {
    const wrapper = setup({
      hostnames: [
        {
          ...pending,
          verificationToken: null,
          verifiedAt: new Date().toISOString(),
          status: 'VERIFIED',
        },
      ],
    })
    expect(wrapper.find('.dns-box').exists()).toBe(false)
  })
})
