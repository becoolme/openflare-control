import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { defineComponent, h } from 'vue'
import WorkerHostnames from '~/components/WorkerHostnames.vue'
import Badge from '~/components/ui/Badge.vue'
import Button from '~/components/ui/Button.vue'
import Icon from '~/components/ui/Icon.vue'
import IconButton from '~/components/ui/IconButton.vue'
import { useI18n } from '~/composables/useI18n'
import {
  canonicalHostname,
  domainConnectApplyUrl,
  domainConnectFallback,
  hasObviousHostnameInputError,
  hostnameTone,
  relativeAge,
  relativeDeadline,
  tlsStateView,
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

beforeEach(() => {
  useI18n().setLocale('en')
})
afterEach(() => {
  useI18n().setLocale('en')
})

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

  it('prefers a routed custom domain and falls back to the platform hostname', () => {
    expect(canonicalHostname(rows)?.hostname).toBe('demo.example.com')
    expect(
      canonicalHostname([
        rows[0]!,
        { hostname: 'www.customer.test', status: 'VERIFIED', kind: 'CUSTOM' },
      ])?.hostname
    ).toBe('www.customer.test')
    expect(
      canonicalHostname([
        rows[0]!,
        { hostname: 'pending.customer.test', status: 'PENDING', kind: 'CUSTOM' },
      ])?.hostname
    ).toBe('demo.example.com')
    expect(canonicalHostname([rows[1]!])).toBeNull()
    expect(canonicalHostname([{ ...rows[1]!, status: 'VERIFIED' }])?.hostname).toBe(
      'api.example.com'
    )
    expect(canonicalHostname([])).toBeNull()
  })
})

describe('WorkerHostnames', () => {
  it('collapses manual setup for the configured hostname only', () => {
    const hostname = 'auto.example.org'
    const w = setup({
      hostnames: [hostname, 'manual.example.org'].map((hostname) => ({
        hostname,
        kind: 'CUSTOM',
        status: 'PENDING',
        verificationToken: 'challenge',
      })),
      dnsStates: new Map([[hostname, { hostname, cloudflareDns: 'configured', phase: 'waiting' }]]),
    })
    const rows = w.findAll('.dns-box')
    expect(rows[0]!.get('[role=status]').text()).toContain('Cloudflare DNS configured')
    expect(rows[0]!.text()).toContain('CNAME auto.example.org')
    expect(rows[0]!.text()).toContain('TXT _openflare.auto.example.org')
    expect(rows[0]!.get('details').attributes('open')).toBeUndefined()
    expect(rows[0]!.get('details').text()).toContain('challenge')
    expect(rows[1]!.find('details').exists()).toBe(false)
    expect(rows[1]!.text()).toContain('challenge')
  })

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

  it('emits remove with the hostname only after confirmation', async () => {
    const w = setup()
    const remove = w.findAll('button').find((b) => b.text() === 'Remove')!
    await remove.trigger('click')
    expect(w.emitted('remove')).toBeUndefined()
    expect(w.text()).toContain('Remove api.example.com?')
    expect(w.text().replace(/\s+/g, ' ')).toContain(
      'DNS verification must be repeated to re-add it'
    )
    const confirm = w.findAll('button').find((b) => b.text() === 'Confirm remove')!
    await confirm.trigger('click')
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

  it('labels the hostname input and connects the inline error to it', () => {
    const conflicted = setup({ error: 'Hostname already claimed' })
    const input = conflicted.get('input[aria-label="Hostname to attach"]')
    const alert = conflicted.get('[role="alert"]')
    expect(alert.text()).toBe('Hostname already claimed')
    expect(input.attributes('aria-invalid')).toBe('true')
    expect(input.attributes('aria-describedby')).toBe(alert.attributes('id'))

    const clear = setup()
    expect(clear.find('[role="alert"]').exists()).toBe(false)
    expect(
      clear.get('input[aria-label="Hostname to attach"]').attributes('aria-describedby')
    ).toBeUndefined()
  })

  it('renders a per-hostname error inside that hostname row only', () => {
    const w = setup({ errors: { 'api.example.com': 'DNS TXT record not found yet' } })
    const starred = w.get('[data-host-error="api.example.com"]')
    expect(starred.text()).toContain('DNS TXT record not found yet')
    const groups = w.findAll('tbody.tbl-grp')
    expect(groups[0]!.text()).not.toContain('DNS TXT record not found yet')
    expect(groups[1]!.text()).toContain('DNS TXT record not found yet')
    expect(w.find('[data-host-error="demo.example.com"]').exists()).toBe(false)
  })

  it('renders the default hostname error once whether or not it is also listed', () => {
    const listed = setup({
      defaultHostname: 'demo.example.com',
      errors: { 'demo.example.com': 'routing switch failed' },
    })
    expect(listed.findAll('[data-host-error="demo.example.com"]')).toHaveLength(1)

    const unlisted = setup({
      hostnames: [{ hostname: 'api.example.com', status: 'PENDING', kind: 'CUSTOM' }],
      defaultHostname: 'demo.example.com',
      errors: { 'demo.example.com': 'routing switch failed' },
    })
    expect(unlisted.findAll('[data-host-error="demo.example.com"]')).toHaveLength(1)
    expect(unlisted.get('[data-host-error="demo.example.com"]').text()).toContain(
      'routing switch failed'
    )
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
    expect(wrapper.findAll('.dns-copy').map((button) => button.attributes('aria-label'))).toEqual([
      'Copy TXT record name for api.example.com',
      'Copy TXT record value for api.example.com',
      'Copy CNAME record name for api.example.com',
      'Copy CNAME record target for api.example.com',
    ])
    expect(wrapper.text()).toContain('Awaiting DNS')
    const buttons = wrapper.findAll('.dns-actions button').map((b) => b.text())
    expect(buttons).toEqual(['Verify DNS', 'Refresh challenge'])
    await wrapper.findAll('.dns-actions button')[0]!.trigger('click')
    expect(wrapper.emitted('verify')![0]).toEqual(['api.example.com'])
  })

  it('marks a preemption challenge without hiding its DNS actions', () => {
    const wrapper = setup({
      hostnames: [{ ...pending, preemption: true }],
      defaultHostname: 'demo.example.com',
    })
    expect(wrapper.get('[data-preemption]').text()).toContain(
      'Another unverified claim for this hostname is pending'
    )
    expect(wrapper.get('[data-preemption]').text().replace(/\s+/g, ' ')).toContain(
      'competing challenge'
    )
    expect(wrapper.findAll('.dns-actions button').map((b) => b.text())).toEqual([
      'Verify DNS',
      'Refresh challenge',
    ])
    expect(wrapper.findAll('button').some((b) => b.text() === 'Remove')).toBe(true)
  })

  it('renders the DNS panel in zh-CN when that locale is selected', () => {
    useI18n().setLocale('zh-CN')
    try {
      const wrapper = setup({ hostnames: [pending], defaultHostname: 'demo.example.com' })
      expect(wrapper.text()).toContain('\u9a8c\u8bc1 DNS')
      expect(wrapper.text()).toContain('\u7b49\u5f85 DNS')
      expect(wrapper.text()).not.toContain('Verify DNS')
      expect(wrapper.text()).not.toContain('Awaiting DNS')
    } finally {
      useI18n().setLocale('en')
    }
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

  it('offers a one-click Domain Connect link when the provider supports it', () => {
    const wrapper = setup({
      hostnames: [pending],
      defaultHostname: 'demo.example.com',
      domainConnect: {
        'api.example.com': {
          supported: true,
          providerName: 'Example DNS',
          applyUrl: 'https://connect.example/v2/domainTemplates/providers/p/services/s/apply?sig=x',
        },
      },
    })
    const link = wrapper.get('a.dc-link')
    expect(link.attributes('href')).toBe(
      'https://connect.example/v2/domainTemplates/providers/p/services/s/apply?sig=x'
    )
    expect(link.attributes('target')).toBe('_blank')
    expect(link.attributes('rel')).toBe('noopener noreferrer')
    expect(link.text()).toContain('Set up DNS automatically')
    expect(link.text()).toContain('at Example DNS')
    // The manual records remain the fallback in the same panel.
    expect(wrapper.find('.dns-tbl').exists()).toBe(true)
  })

  it('keeps the manual instructions with a fallback note when the provider cannot offer one-click', () => {
    const wrapper = setup({
      hostnames: [pending],
      defaultHostname: 'demo.example.com',
      domainConnect: {
        'api.example.com': { supported: false, reason: 'template_not_supported' },
      },
    })
    expect(wrapper.find('a.dc-link').exists()).toBe(false)
    expect(wrapper.get('.dc-fallback').text()).toContain('Add the records below manually')
    expect(wrapper.find('.dns-tbl').exists()).toBe(true)
  })

  it('shows the detection state without hiding the manual instructions', () => {
    const wrapper = setup({
      hostnames: [pending],
      defaultHostname: 'demo.example.com',
      domainConnect: { 'api.example.com': 'loading' },
    })
    expect(wrapper.get('.dc-state').text()).toContain('Checking for one-click DNS setup')
    expect(wrapper.find('.dns-tbl').exists()).toBe(true)
  })
})

describe('domainConnect helpers', () => {
  it('renders a link only for a supported answer with an apply URL', () => {
    expect(
      domainConnectApplyUrl({ supported: true, applyUrl: 'https://connect.example/apply' })
    ).toBe('https://connect.example/apply')
    expect(domainConnectApplyUrl({ supported: true })).toBeNull()
    expect(
      domainConnectApplyUrl({ supported: false, applyUrl: 'https://connect.example' })
    ).toBeNull()
    expect(domainConnectApplyUrl('loading')).toBeNull()
    expect(domainConnectApplyUrl(undefined)).toBeNull()
    expect(domainConnectApplyUrl({ supported: true, applyUrl: 'javascript:alert(1)' })).toBeNull()
    expect(
      domainConnectApplyUrl({ supported: true, applyUrl: 'http://connect.example' })
    ).toBeNull()
  })

  it('explains definitive fallbacks but stays quiet for transient or disabled states', () => {
    expect(domainConnectFallback({ supported: false, reason: 'no_domain_connect' })).toContain(
      'does not offer one-click setup'
    )
    expect(domainConnectFallback({ supported: false, reason: 'template_not_supported' })).toContain(
      'has not enabled automatic setup'
    )
    expect(domainConnectFallback({ supported: false, reason: 'apex_not_supported' })).toContain(
      'needs a subdomain'
    )
    expect(domainConnectFallback({ supported: false, reason: 'unavailable' })).toContain(
      'could not be reached'
    )
    expect(domainConnectFallback({ supported: false, reason: 'not_configured' })).toBeNull()
    expect(domainConnectFallback({ supported: false, reason: 'verification_expired' })).toBeNull()
    expect(domainConnectFallback({ supported: true })).toBeNull()
  })
})

describe('tlsStateView', () => {
  const base = {
    hostname: 'api.example.com',
    status: 'VERIFIED',
    kind: 'CUSTOM',
    verifiedAt: new Date().toISOString(),
  }
  const now = new Date('2026-01-15T12:00:00Z').getTime()

  it('is untested when the plane never probed — absence, not a claim', () => {
    const view = tlsStateView(base, { nowMs: now })
    expect(view.state).toBe('untested')
    expect(view.label).toBe('TLS not yet checked')
    expect(view.tone).toBe('neu')
  })

  it('active shows the expiry date with an ok tone', () => {
    const view = tlsStateView(
      {
        ...base,
        tlsStatus: 'ACTIVE',
        certExpiresAt: '2027-03-04T00:00:00Z',
        tlsCheckedAt: '2026-01-15T11:55:00Z',
      },
      { nowMs: now }
    )
    expect(view.state).toBe('active')
    expect(view.tone).toBe('ok')
    expect(view.detail).toContain('Mar 4, 2027')
    expect(view.detail).not.toContain('overdue')
    expect(view.checkedAgo).toBe('5m ago')
  })

  it('warns when a still-valid certificate is inside the renewal window', () => {
    const view = tlsStateView(
      { ...base, tlsStatus: 'ACTIVE', certExpiresAt: '2026-01-20T00:00:00Z' },
      { nowMs: now }
    )
    expect(view.tone).toBe('warn')
    expect(view.expiringSoon).toBe(true)
    expect(view.detail).toContain('overdue')
    expect(view.hint).toContain('renewal')
  })

  it('pending carries the probe error and issuance guidance', () => {
    const view = tlsStateView(
      {
        ...base,
        tlsStatus: 'PENDING',
        tlsError: 'no certificate issued for this hostname',
        tlsErrorKind: 'no-cert',
      },
      { nowMs: now }
    )
    expect(view.state).toBe('pending')
    expect(view.tone).toBe('warn')
    expect(view.detail).toBe('no certificate issued for this hostname')
    expect(view.hint).toContain('in progress')
  })

  it('failed no-cert gives ACME/HTTP-01 remediation', () => {
    const view = tlsStateView(
      { ...base, tlsStatus: 'FAILED', tlsError: 'x', tlsErrorKind: 'no-cert' },
      { nowMs: now }
    )
    expect(view.state).toBe('failed')
    expect(view.tone).toBe('err')
    expect(view.hint).toContain('port 80')
    expect(view.hint).toContain('HTTP-01')
  })

  it('failed dns names the CNAME target when one is known', () => {
    const view = tlsStateView(
      { ...base, tlsStatus: 'FAILED', tlsError: 'x', tlsErrorKind: 'dns' },
      { nowMs: now, edgeTarget: 'demo.workers.example.com' }
    )
    expect(view.hint).toContain('demo.workers.example.com')
    expect(view.hint).toContain('CNAME')
  })

  it('failed kinds point at the right layer', () => {
    const cases: Array<[string, string]> = [
      ['connect', 'port 443'],
      ['cert-expired', 'renewal'],
      ['cert-mismatch', 'does not point at this edge'],
      ['cert-untrusted', 'not point at this edge'],
      ['blocked', 'non-public'],
    ]
    for (const [kind, needle] of cases) {
      const view = tlsStateView(
        { ...base, tlsStatus: 'FAILED', tlsError: 'x', tlsErrorKind: kind },
        { nowMs: now }
      )
      expect(view.hint, kind).toContain(needle)
    }
  })

  it('carries the action-required marker and the automatic retry deadline', () => {
    const view = tlsStateView(
      {
        ...base,
        tlsStatus: 'FAILED',
        tlsError: 'x',
        tlsErrorKind: 'dns',
        tlsActionRequired: true,
        tlsNextRetryAt: '2026-01-15T12:08:00Z',
      },
      { nowMs: now }
    )
    expect(view.actionRequired).toBe(true)
    expect(view.nextRetryLabel).toBe('retry in 8m')
  })

  it('surfaces staleness without hiding the verdict', () => {
    const view = tlsStateView(
      { ...base, tlsStatus: 'ACTIVE', tlsStale: true, tlsCheckedAt: '2026-01-15T11:00:00Z' },
      { nowMs: now }
    )
    expect(view.stale).toBe(true)
    expect(view.state).toBe('active')
  })
})

describe('relativeDeadline', () => {
  const now = new Date('2026-01-15T12:00:00Z').getTime()
  it('compacts future retry times and marks overdue retries honestly', () => {
    expect(relativeDeadline('2026-01-15T12:08:00Z', now)).toBe('retry in 8m')
    expect(relativeDeadline('2026-01-15T13:30:00Z', now)).toBe('retry in 2h')
    expect(relativeDeadline('2026-01-15T11:59:00Z', now)).toBe('retry due now')
  })
})

describe('relativeAge', () => {
  const now = new Date('2026-01-15T12:00:00Z').getTime()
  it('compacts probe ages', () => {
    expect(relativeAge('2026-01-15T11:59:40Z', now)).toBe('just now')
    expect(relativeAge('2026-01-15T11:55:00Z', now)).toBe('5m ago')
    expect(relativeAge('2026-01-15T09:00:00Z', now)).toBe('3h ago')
    expect(relativeAge('2026-01-12T12:00:00Z', now)).toBe('3d ago')
  })
})

describe('WorkerHostnames TLS lifecycle rendering', () => {
  const verified = {
    hostname: 'api.example.com',
    status: 'VERIFIED',
    kind: 'CUSTOM',
    verifiedAt: new Date().toISOString(),
  }

  it('never renders the retired static "TLS untested" claim', () => {
    const w = setup({ hostnames: [verified] })
    expect(w.text()).not.toContain('TLS untested')
    expect(w.text()).toContain('TLS not yet checked')
  })

  it('renders the active state with expiry and emits tls-check', async () => {
    const w = setup({
      hostnames: [
        {
          ...verified,
          tlsStatus: 'ACTIVE',
          certExpiresAt: new Date(Date.now() + 60 * 86_400_000).toISOString(),
          tlsCheckedAt: new Date().toISOString(),
        },
      ],
    })
    expect(w.text()).toContain('TLS active')
    expect(w.text()).toContain('cert expires')
    expect(w.text()).toContain('checked just now')
    const check = w.findAll('button').find((b) => b.text() === 'Check TLS')!
    await check.trigger('click')
    expect(w.emitted('tlsCheck')).toEqual([['api.example.com']])
  })

  it('localizes TLS relative times without parsing English helper output', () => {
    useI18n().setLocale('zh-CN')
    const w = setup({
      hostnames: [
        {
          ...verified,
          tlsStatus: 'FAILED',
          tlsErrorKind: 'dns',
          tlsError: 'the hostname does not resolve',
          tlsCheckedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
          tlsNextRetryAt: new Date(Date.now() + 8 * 60_000).toISOString(),
        },
      ],
    })
    expect(w.text()).toContain('5 \u5206\u949f\u524d')
    expect(w.text()).toContain('8\u5206\u949f\u540e\u91cd\u8bd5')
    expect(w.text()).not.toContain('5m ago')
    expect(w.text()).not.toContain('retry in 8m')
  })

  it('renders the TLS hint and check age in zh-CN when that locale is selected', () => {
    useI18n().setLocale('zh-CN')
    try {
      const w = setup({
        hostnames: [
          {
            ...verified,
            tlsStatus: 'PENDING',
            tlsErrorKind: 'dns',
            tlsError: 'NXDOMAIN',
            tlsCheckedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
          },
        ],
      })
      expect(w.text()).toContain('\u6b63\u5728\u7b49\u5f85 DNS')
      expect(w.text()).toContain('5 \u5206\u949f\u524d')
      expect(w.text()).not.toContain('Waiting for DNS')
      expect(w.text()).not.toContain('5m ago')
    } finally {
      useI18n().setLocale('en')
    }
  })

  it('renders failure detail and the remediation hint', () => {
    const w = setup({
      hostnames: [
        {
          ...verified,
          tlsStatus: 'FAILED',
          tlsErrorKind: 'no-cert',
          tlsError:
            'no certificate issued for this hostname — the edge serves its fallback certificate',
        },
      ],
    })
    expect(w.text()).toContain('TLS failed')
    expect(w.text()).toContain('fallback certificate')
    expect(w.text()).toContain('HTTP-01')
  })

  it('renders action required with the next retry time and emits retry now', async () => {
    const w = setup({
      hostnames: [
        {
          ...verified,
          tlsStatus: 'FAILED',
          tlsErrorKind: 'dns',
          tlsError: 'the hostname does not resolve',
          tlsActionRequired: true,
          tlsNextRetryAt: new Date(Date.now() + 8 * 60_000).toISOString(),
        },
      ],
    })
    expect(w.text()).toContain('action required')
    expect(w.text()).toContain('retry in 8m')
    const retry = w.findAll('button').find((b) => b.text() === 'Retry now')!
    await retry.trigger('click')
    expect(w.emitted('tlsCheck')).toEqual([['api.example.com']])
  })

  it('renders pending with issuance guidance', () => {
    const w = setup({
      hostnames: [
        {
          ...verified,
          tlsStatus: 'PENDING',
          tlsErrorKind: 'no-cert',
          tlsError: 'no certificate issued for this hostname',
        },
      ],
    })
    expect(w.text()).toContain('TLS pending')
    expect(w.text()).toContain('in progress')
  })
})
