import { flushPromises, mount } from '@vue/test-utils'
import { ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import UiButton from '~/components/ui/Button.vue'
import UiBadge from '~/components/ui/Badge.vue'
import I18nText from '~/components/I18nText.vue'
import { requestStepUp, useStepUp, type StepUpChallenge } from '~/composables/useStepUp'

const api = vi.fn()
const proof = vi.fn()
const principal = ref<{ kind: 'admin' | 'member'; login: string } | null>({
  kind: 'admin',
  login: 'admin',
})

vi.mock('~/composables/useConsoleApi', async (original) => ({
  ...(await original<typeof import('~/composables/useConsoleApi')>()),
  consoleApi: (...args: unknown[]) => api(...args),
}))
vi.mock('~/utils/passkeys', async (original) => ({
  ...(await original<typeof import('~/utils/passkeys')>()),
  passkeySupport: () => ({ ok: true }),
  passkeyProof: (...args: unknown[]) => proof(...args),
}))
vi.mock('~/composables/useConsoleAuth', async (original) => ({
  ...(await original<typeof import('~/composables/useConsoleAuth')>()),
  useConsoleAuth: () => ({
    principal,
    legacyBasicAuth: ref(false),
    enrollmentRequired: ref(false),
    loaded: ref(true),
    refresh: async () => {},
    signOut: async () => {},
  }),
}))

const { ConsoleApiError } = await import('~/composables/useConsoleApi')
const StepUpDialog = (await import('~/components/StepUpDialog.vue')).default
const SecurityStepUp = (await import('~/components/SecurityStepUp.vue')).default

const global = {
  components: { UiButton, UiBadge, I18nText },
  stubs: { teleport: true, UiIcon: true, UiSkeleton: true },
}

const challenge = (over: Partial<StepUpChallenge> = {}): StepUpChallenge => ({
  action: 'workers.delete',
  label: 'Delete a worker',
  methods: ['passkey', 'totp', 'recovery'],
  mode: 'always',
  resource: '/api/v1/cells/c1/teams/t1/workers/app',
  message: "Confirm it's you to delete a worker",
  ...over,
})

beforeEach(() => {
  api.mockReset()
  proof.mockReset()
})
afterEach(() => {
  // Leave no challenge behind for the next test.
  const { current, cancel } = useStepUp()
  while (current.value) cancel()
})

describe('StepUpDialog', () => {
  it('stays closed without a challenge', () => {
    const dialog = mount(StepUpDialog, { global })
    expect(dialog.find('[data-test="step-up-dialog"]').exists()).toBe(false)
  })

  it('confirms with a passkey bound to the action and resource', async () => {
    const dialog = mount(StepUpDialog, { global })
    const settled = requestStepUp(challenge())
    await flushPromises()
    expect(dialog.get('[data-test="step-up-action"]').text()).toBe('Delete a worker')
    // It interrupts whatever dialog the request came from, so it stacks above.
    expect(dialog.get('.dlg-backdrop').classes()).toContain('dlg-backdrop--top')
    expect(dialog.get('[data-test="step-up-method-passkey"]').attributes('aria-pressed')).toBe(
      'true'
    )
    proof.mockResolvedValue({ method: 'passkey', response: { id: 'cred' } })
    api.mockResolvedValue({ purpose: 'step_up', stepUpToken: 'ofsu_tok' })
    await dialog.get('form').trigger('submit')
    await flushPromises()
    expect(proof).toHaveBeenCalledWith(
      'step_up',
      {
        action: 'workers.delete',
        resource: '/api/v1/cells/c1/teams/t1/workers/app',
      },
      expect.any(Function)
    )
    expect(api).toHaveBeenCalledWith('/api/v1/auth/verify', {
      method: 'POST',
      body: {
        method: 'passkey',
        response: { id: 'cred' },
        purpose: 'step_up',
        action: 'workers.delete',
        resource: '/api/v1/cells/c1/teams/t1/workers/app',
      },
    })
    await expect(settled).resolves.toEqual({ stepUpToken: 'ofsu_tok' })
    expect(dialog.find('[data-test="step-up-dialog"]').exists()).toBe(false)
  })

  it('keeps the dialog open on a wrong code, then confirms with an authenticator code', async () => {
    const dialog = mount(StepUpDialog, { global })
    const settled = requestStepUp(challenge({ mode: 'grace', methods: ['totp', 'recovery'] }))
    await flushPromises()
    expect(dialog.find('[data-test="step-up-method-passkey"]').exists()).toBe(false)
    await dialog.get('[data-test="step-up-code"]').setValue('123 456')
    api.mockRejectedValueOnce(new ConsoleApiError(401, 'Invalid code', 'OF_SECOND_FACTOR_INVALID'))
    await dialog.get('form').trigger('submit')
    await flushPromises()
    expect(dialog.get('[data-test="step-up-error"]').text()).toBe('Invalid code')
    expect(dialog.find('[data-test="step-up-dialog"]').exists()).toBe(true)

    api.mockResolvedValueOnce({ purpose: 'step_up' })
    await dialog.get('form').trigger('submit')
    await flushPromises()
    expect(api.mock.calls.at(-1)![1].body).toEqual({
      method: 'totp',
      code: '123456',
      purpose: 'step_up',
      action: 'workers.delete',
      resource: '/api/v1/cells/c1/teams/t1/workers/app',
    })
    await expect(settled).resolves.toEqual({})
  })

  it('offers a recovery code and cancels with null', async () => {
    const dialog = mount(StepUpDialog, { global })
    const settled = requestStepUp(challenge({ methods: ['totp', 'recovery'] }))
    await flushPromises()
    await dialog.get('[data-test="step-up-method-recovery"]').trigger('click')
    expect(dialog.text()).toContain('Recovery code')
    await dialog.get('[data-test="step-up-cancel"]').trigger('click')
    await expect(settled).resolves.toBeNull()
    expect(api).not.toHaveBeenCalled()
  })
})

const catalog = {
  categories: [
    {
      id: 'auth',
      label: 'Second factor and step-up policy',
      actions: [
        {
          id: 'auth.policy.update',
          label: 'Change the step-up policy',
          risk: 'critical',
          recommended: 'grace',
          alwaysProtected: true,
          mutation: true,
          reserved: false,
        },
      ],
    },
    {
      id: 'workers',
      label: 'Workers and deployments',
      actions: [
        {
          id: 'workers.delete',
          label: 'Delete a worker',
          risk: 'high',
          recommended: 'grace',
          alwaysProtected: false,
          mutation: true,
          reserved: false,
        },
      ],
    },
  ],
}
const policy = (over: Record<string, unknown> = {}) => ({
  preset: 'recommended',
  requireEnrollment: 'off',
  signInRequired: true,
  graceMinutes: 5,
  memberBearerAllowed: false,
  actions: { 'auth.policy.update': 'grace', 'workers.delete': 'grace' },
  updatedAt: null,
  updatedBy: null,
  ...over,
})

type PolicyBody = { preset?: string; actions?: Record<string, string>; [key: string]: unknown }

describe('SecurityStepUp', () => {
  beforeEach(() => {
    principal.value = { kind: 'admin', login: 'admin' }
    api.mockImplementation(
      async (path: string, options: { method?: string; body?: PolicyBody } = {}) => {
        if (path === '/api/v1/auth/step-up/actions') return catalog
        if (path === '/api/v1/auth/step-up/policy' && !options.method) return policy()
        if (path === '/api/v1/auth/step-up/policy' && options.method === 'PUT')
          return options.body?.preset
            ? policy({ preset: options.body.preset })
            : policy({
                preset: 'custom',
                ...options.body,
                actions: { ...policy().actions, ...options.body?.actions },
              })
        throw new Error('unexpected ' + path)
      }
    )
  })

  it('is hidden from members', async () => {
    principal.value = { kind: 'member', login: 'm' }
    const panel = mount(SecurityStepUp, { global })
    await flushPromises()
    expect(panel.find('[data-test="security-step-up"]').exists()).toBe(false)
    expect(api).not.toHaveBeenCalled()
  })

  it('locks always-protected actions out of off', async () => {
    const panel = mount(SecurityStepUp, { global })
    await flushPromises()
    const locked = panel.get('[data-test="step-up-action-auth.policy.update"]')
    expect(locked.find('[data-test="step-up-locked"]').exists()).toBe(true)
    expect(locked.get('option[value="off"]').attributes('disabled')).toBeDefined()
    const open = panel.get('[data-test="step-up-action-workers.delete"]')
    expect(open.find('[data-test="step-up-locked"]').exists()).toBe(false)
    expect(open.get('option[value="off"]').attributes('disabled')).toBeUndefined()
    expect(panel.get('[data-test="step-up-preset-recommended"]').attributes('aria-pressed')).toBe(
      'true'
    )
  })

  it('saves only what changed', async () => {
    const panel = mount(SecurityStepUp, { global })
    await flushPromises()
    expect(panel.get('[data-test="step-up-save"]').attributes('disabled')).toBeDefined()
    await panel.get('select[data-test="step-up-mode-workers.delete"]').setValue('always')
    await panel.get('[data-test="step-up-grace"]').setValue('15')
    await panel.get('[data-test="step-up-member-bearer"]').setValue(true)
    await panel.get('[data-test="step-up-save"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenLastCalledWith('/api/v1/auth/step-up/policy', {
      method: 'PUT',
      body: {
        graceMinutes: 15,
        memberBearerAllowed: true,
        actions: { 'workers.delete': 'always' },
      },
    })
    expect(panel.get('[data-test="step-up-policy-note"]').text()).toBe('Step-up policy saved.')
    expect(panel.find('[data-test="step-up-preset-custom"]').exists()).toBe(true)
  })

  it('explains the grace-minute range beside the field while invalid', async () => {
    const panel = mount(SecurityStepUp, { global })
    await flushPromises()
    const grace = panel.get('[data-test="step-up-grace"]')
    await grace.setValue('90')

    const id = grace.attributes('id')
    expect(panel.get(`#${id}-hint`).text()).toContain('1 to 60 minutes')
    expect(panel.get(`#${id}-error`).text()).toContain('whole number from 1 to 60')
    expect(grace.attributes('aria-invalid')).toBe('true')
    expect(grace.attributes('aria-describedby')).toBe(`${id}-error ${id}-hint`)
    expect(panel.get('[data-test="step-up-save"]').attributes('disabled')).toBeDefined()
  })

  it('applies a preset', async () => {
    const panel = mount(SecurityStepUp, { global })
    await flushPromises()
    await panel.get('[data-test="step-up-preset-strict"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenLastCalledWith('/api/v1/auth/step-up/policy', {
      method: 'PUT',
      body: { preset: 'strict' },
    })
    expect(panel.get('[data-test="step-up-preset-strict"]').attributes('aria-pressed')).toBe('true')
  })

  it('confirms a preset over a saved custom policy even with a clean draft', async () => {
    // The saved policy is custom, so the draft equals it: there are no
    // unsaved edits, but applying a preset still discards every custom
    // per-action mode and must ask first.
    api.mockImplementation(
      async (path: string, options: { method?: string; body?: PolicyBody } = {}) => {
        if (path === '/api/v1/auth/step-up/actions') return catalog
        if (path === '/api/v1/auth/step-up/policy' && !options.method)
          return policy({
            preset: 'custom',
            actions: { 'auth.policy.update': 'always', 'workers.delete': 'off' },
          })
        if (path === '/api/v1/auth/step-up/policy' && options.method === 'PUT')
          return options.body?.preset
            ? policy({ preset: options.body.preset })
            : policy({ preset: 'custom', ...options.body })
        throw new Error('unexpected ' + path)
      }
    )
    const panel = mount(SecurityStepUp, { global })
    await flushPromises()
    expect(panel.find('[data-test="step-up-preset-custom"]').exists()).toBe(true)
    await panel.get('[data-test="step-up-preset-strict"]').trigger('click')
    await flushPromises()
    expect(
      api.mock.calls.some(
        ([path, options]) =>
          path === '/api/v1/auth/step-up/policy' &&
          (options as { method?: string; body?: PolicyBody } | undefined)?.method === 'PUT'
      )
    ).toBe(false)
    const bar = panel.get('[data-test="step-up-preset-confirm-bar"]')
    expect(bar.text()).toContain('Apply the Strict preset?')
    expect(bar.text()).toContain('discards your custom per-action modes')
    expect(bar.text()).not.toContain('unsaved edits')
    // Confirming applies the named preset.
    await panel.get('[data-test="step-up-preset-confirm"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenLastCalledWith('/api/v1/auth/step-up/policy', {
      method: 'PUT',
      body: { preset: 'strict' },
    })
    expect(panel.find('[data-test="step-up-preset-confirm"]').exists()).toBe(false)
  })

  it('confirms a preset that would discard unsaved edits instead of saving at once', async () => {
    const panel = mount(SecurityStepUp, { global })
    await flushPromises()
    await panel.get('select[data-test="step-up-mode-workers.delete"]').setValue('always')
    await panel.get('[data-test="step-up-preset-strict"]').trigger('click')
    await flushPromises()
    expect(
      api.mock.calls.some(
        ([path, options]) =>
          path === '/api/v1/auth/step-up/policy' &&
          (options as { method?: string; body?: PolicyBody } | undefined)?.method === 'PUT'
      )
    ).toBe(false)
    expect(panel.text()).toContain('discards your unsaved edits')
    // Cancel via the bar button restores normal flow; the draft edit survives.
    const cancel = panel.findAll('button').find((b) => b.text() === 'Cancel')!
    await cancel.trigger('click')
    await flushPromises()
    expect(panel.find('[data-test="step-up-preset-confirm"]').exists()).toBe(false)
    // Clicking again re-arms, and confirming applies the preset.
    await panel.get('[data-test="step-up-preset-strict"]').trigger('click')
    await panel.get('[data-test="step-up-preset-confirm"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenLastCalledWith('/api/v1/auth/step-up/policy', {
      method: 'PUT',
      body: { preset: 'strict' },
    })
  })

  it('moves focus into the preset confirmation on arm and back on Escape', async () => {
    const panel = mount(SecurityStepUp, { global, attachTo: document.body })
    await flushPromises()
    await panel.get('select[data-test="step-up-mode-workers.delete"]').setValue('always')
    const preset = panel.get('[data-test="step-up-preset-strict"]')
    ;(preset.element as HTMLElement).focus()
    await preset.trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(panel.get('[data-test="step-up-preset-confirm"]').element)
    await panel.get('[data-test="step-up-preset-confirm"]').trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(panel.find('[data-test="step-up-preset-confirm"]').exists()).toBe(false)
    expect(document.activeElement).toBe(preset.element)
    // Re-arming and then reverting the only edit from the mode select
    // disarms the bar without stealing focus from that select.
    await preset.trigger('click')
    await flushPromises()
    expect(panel.find('[data-test="step-up-preset-confirm"]').exists()).toBe(true)
    const mode = panel.get('select[data-test="step-up-mode-workers.delete"]')
    ;(mode.element as HTMLElement).focus()
    await mode.setValue('grace')
    await flushPromises()
    expect(panel.find('[data-test="step-up-preset-confirm"]').exists()).toBe(false)
    expect(document.activeElement).toBe(mode.element)
    // Confirming a re-armed bar applies the preset and returns focus to the
    // preset segment that armed it.
    await mode.setValue('always')
    ;(preset.element as HTMLElement).focus()
    await preset.trigger('click')
    await flushPromises()
    await panel.get('[data-test="step-up-preset-confirm"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenLastCalledWith('/api/v1/auth/step-up/policy', {
      method: 'PUT',
      body: { preset: 'strict' },
    })
    expect(document.activeElement).toBe(preset.element)
    panel.unmount()
    document.body.innerHTML = ''
  })

  it('clears an armed preset confirmation when the draft is saved instead', async () => {
    const panel = mount(SecurityStepUp, { global })
    await flushPromises()
    await panel.get('select[data-test="step-up-mode-workers.delete"]').setValue('always')
    await panel.get('[data-test="step-up-preset-strict"]').trigger('click')
    await flushPromises()
    expect(panel.find('[data-test="step-up-preset-confirm"]').exists()).toBe(true)
    await panel.get('[data-test="step-up-save"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenLastCalledWith('/api/v1/auth/step-up/policy', {
      method: 'PUT',
      body: { actions: { 'workers.delete': 'always' } },
    })
    expect(panel.find('[data-test="step-up-preset-confirm"]').exists()).toBe(false)
  })

  it('does not resurrect an armed preset confirmation after reverting to a clean draft', async () => {
    const panel = mount(SecurityStepUp, { global })
    await flushPromises()
    const mode = panel.get('select[data-test="step-up-mode-workers.delete"]')
    await mode.setValue('always')
    await panel.get('[data-test="step-up-preset-strict"]').trigger('click')
    await flushPromises()
    expect(panel.find('[data-test="step-up-preset-confirm"]').exists()).toBe(true)
    // Reverting the only edit makes the draft clean: the bar is gone for good.
    await mode.setValue('grace')
    await flushPromises()
    expect(panel.find('[data-test="step-up-preset-confirm"]').exists()).toBe(false)
    // A later unrelated edit does not resurrect it.
    await panel.get('[data-test="step-up-grace"]').setValue('15')
    await flushPromises()
    expect(panel.find('[data-test="step-up-preset-confirm"]').exists()).toBe(false)
  })

  it('shows a cancelled confirmation as an error', async () => {
    const panel = mount(SecurityStepUp, { global })
    await flushPromises()
    api.mockRejectedValueOnce(
      new ConsoleApiError(
        403,
        'Not confirmed: Change the step-up policy was cancelled.',
        'OF_STEP_UP_CANCELLED'
      )
    )
    await panel.get('[data-test="step-up-preset-off"]').trigger('click')
    await flushPromises()
    expect(panel.get('[data-test="step-up-policy-error"]').text()).toContain('cancelled')
    // An action failure is not an initial-load failure: no Retry reload.
    expect(panel.findAll('button').some((b) => b.text().trim() === 'Retry')).toBe(false)
  })

  it('retries the initial load in place after a transient failure', async () => {
    let actionsCalls = 0
    api.mockImplementation(
      async (path: string, options: { method?: string; body?: PolicyBody } = {}) => {
        if (path === '/api/v1/auth/step-up/actions') {
          actionsCalls += 1
          if (actionsCalls === 1) throw new Error('step-up catalog down')
          return catalog
        }
        if (path === '/api/v1/auth/step-up/policy' && !options.method) return policy()
        throw new Error('unexpected ' + path)
      }
    )
    const panel = mount(SecurityStepUp, { global })
    await flushPromises()
    expect(panel.get('[data-test="step-up-policy-error"]').text()).toContain('step-up catalog down')
    await panel
      .findAll('button')
      .find((b) => b.text().trim() === 'Retry')!
      .trigger('click')
    await flushPromises()
    expect(actionsCalls).toBe(2)
    expect(panel.find('[data-test="step-up-policy-error"]').exists()).toBe(false)
    expect(panel.find('[data-test="step-up-preset-recommended"]').exists()).toBe(true)
  })
})
