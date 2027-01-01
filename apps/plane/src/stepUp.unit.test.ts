import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { createAdminApp } from './admin/index.js'
import { stepUpCatalogBody } from './admin/stepUp.js'
import { createOAuthApp } from './mcp/oauth.js'
import { managementRoutes } from './openapi/document.js'
import {
  STEP_UP_ACTIONS,
  STEP_UP_CATEGORIES,
  STEP_UP_EXEMPT_ROUTES,
  STEP_UP_SENSITIVE_READS,
  stepUpAction,
  stepUpActionForRoute,
  stepUpActionOf,
  type StepUpMode,
} from './stepUp/catalog.js'
import {
  AUDIT_ACTION_CHANGES_MAX,
  applyPolicyUpdate,
  effectivePolicy,
  policyDiff,
  presetModes,
  presetOf,
  recommendedPolicy,
  requiredStepUp,
  stepUpPolicyUpdateInput,
} from './stepUp/policy.js'
import {
  INLINE_PROOF_ACTIONS,
  STEP_UP_TOKEN,
  StepUpRequiredError,
  stepUpResourceMatches,
  stepUpResourceTemplate,
} from './stepUp/enforce.js'

const app = createAdminApp({
  pool: {} as never,
  adminToken: 'x'.repeat(40),
  secrets: { encrypt: (v: string) => v, decrypt: (v: string) => v },
} as never)
const oauth = createOAuthApp(
  { pool: {} as never, adminToken: 'x'.repeat(40), secrets: {} as never },
  { enabled: true, allowedOrigins: [], accessTokenTtlS: 60, refreshTokenTtlS: 60 }
)
const key = (method: string, path: string) => `${method} ${path}`
const registered = new Set([
  ...managementRoutes(app).map((r) => key(r.method, r.path)),
  ...oauth.routes.filter((r) => r.method !== 'ALL').map((r) => key(r.method, r.path)),
])
const exempt = new Set(STEP_UP_EXEMPT_ROUTES.map((e) => e.route))

const ALWAYS_PROTECTED = [
  'auth.policy.update',
  'auth.mfa.enroll',
  'auth.mfa.remove',
  'auth.recovery_codes.regenerate',
  'members.mfa.reset',
]

/** The Recommended table of the 2FA design (#374), by action id. */
const RECOMMENDED_GRACE = [
  // identity and access
  'members.create',
  'members.credential.rotate',
  'members.revoke',
  'teams.member.grant',
  'teams.member.revoke',
  'api_keys.create',
  'api_keys.update',
  'api_keys.revoke',
  'cli_auth.approve',
  'mcp.consent.approve',
  'workers.token.create',
  'workers.token.revoke',
  // destructive
  'workers.delete',
  'd1.database.delete',
  'd1.database.time_travel_restore',
  'workers.do_class.pre_deploy_restore',
  'kv.namespace.delete',
  'r2.bucket.delete',
  'queues.delete',
  'hyperdrive.delete',
  'containers.delete',
  // secrets
  'workers.secret.set',
  'workers.secret.delete',
  'containers.secret.set',
  'containers.secret.delete',
  'secrets_store.secret.set',
  'secrets_store.secret.delete',
  'extension_config.set',
  'extension_config.delete',
  'r2.s3_token.create',
  'r2.s3_token.revoke',
  'registry_credentials.create',
  'registry_credentials.update',
  'registry_credentials.delete',
  'mtls_certificates.create',
  'mtls_certificates.rotate',
  'mtls_certificates.delete',
  'git.connection.create',
  'git.connection.update',
  'teams.notification_channel.create',
  'teams.notification_channel.rotate_secret',
  // installation
  'backups.delete',
  'backups.restore',
  'installation.update.start',
  'installation.update_channel.set',
  'installation.edge_mode.set',
  'installation.scale_zero.set',
  'notifications.channel.create',
  'notifications.channel.update',
  'notifications.channel.delete',
  'notifications.channel.rotate_secret',
  'workers.hostname.release',
  'containers.domain.remove',
  // sensitive reads
  'backups.download',
  'd1.database.export',
  'd1.database.export.download',
  'audit.read',
  'workers.git.preview.link',
  'containers.git.preview.link',
  'workers.version_preview.link',
]

describe('step-up action catalog', () => {
  it('maps every mutating /api/v1 route to an action id or a documented exemption', () => {
    const mutations = managementRoutes(app).filter((r) => r.method !== 'GET')
    expect(mutations.length).toBeGreaterThan(150)
    const missing = mutations
      .map((r) => key(r.method, r.path))
      .filter((route) => !exempt.has(route) && !stepUpActionForRoute(...split(route)))
    expect(missing).toEqual([])
  })

  it('maps the listed sensitive reads to action ids', () => {
    for (const route of STEP_UP_SENSITIVE_READS) {
      expect(registered.has(route), route).toBe(true)
      const action = stepUpActionForRoute(...split(route))
      expect(action, route).toBeDefined()
      expect(action?.mutation).toBe(false)
      expect(action?.category).toBe('sensitive_reads')
    }
    expect(stepUpActionForRoute('GET', '/api/v1/cells/:cellId/certificates')).toMatchObject({
      id: 'certificates.private_key.read',
      risk: 'critical',
      recommended: 'grace',
    })
    expect(stepUpActionForRoute('GET', '/api/v1/cells/:cellId/render-inputs')).toMatchObject({
      id: 'cells.render_inputs.read',
      risk: 'critical',
      recommended: 'grace',
    })
    // Starting a mediated container exec is the same sensitive read as
    // reading its output.
    expect(
      stepUpActionForRoute('POST', '/api/v1/cells/:cellId/teams/:teamId/containers/:name/exec')?.id
    ).toBe('containers.exec')
    expect(
      stepUpActionForRoute(
        'POST',
        '/api/v1/cells/:cellId/teams/:teamId/containers/:name/secrets/:key/reveal'
      )
    ).toMatchObject({
      id: 'containers.secret.reveal',
      category: 'sensitive_reads',
      mutation: false,
      recommended: 'grace',
    })
    for (const [method, route, id] of [
      ['POST', '/api/v1/cells/:cellId/d1/databases/:databaseId/export', 'd1.database.export'],
      [
        'POST',
        '/api/v1/cells/:cellId/d1/databases/:databaseId/exports/:opId/download-url',
        'd1.database.export.download',
      ],
    ] as const)
      expect(stepUpActionForRoute(method, route)).toMatchObject({
        id,
        category: 'sensitive_reads',
        mutation: false,
        recommended: 'grace',
      })
    // Both preview-link POSTs only read, but a TOKEN preview's link decrypts
    // the persistent preview access token, so minting one is a sensitive
    // read like `containers.secret.reveal`, not a routine worker/container
    // mutation that Recommended leaves off.
    for (const [route, id] of [
      [
        '/api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/previews/:previewId/link',
        'workers.git.preview.link',
      ],
      [
        '/api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/previews/:previewId/link',
        'containers.git.preview.link',
      ],
      [
        '/api/v1/cells/:cellId/teams/:teamId/workers/:name/version-previews/:previewId/link',
        'workers.version_preview.link',
      ],
    ] as const) {
      expect(stepUpActionForRoute('POST', route)).toMatchObject({
        id,
        category: 'sensitive_reads',
        mutation: false,
        recommended: 'grace',
        risk: 'critical',
      })
      expect(requiredStepUp(id, recommendedPolicy())).toEqual({
        action: id,
        mode: 'grace',
        graceMinutes: 5,
      })
    }
  })

  it('classifies lost-cell disaster actions and binds them to route templates', () => {
    expect(
      stepUpActionForRoute(
        'POST',
        '/api/v1/cells/:cellId/teams/:teamId/containers/:name/restore-elsewhere'
      )
    ).toMatchObject({
      id: 'containers.restore_elsewhere',
      category: 'destructive',
      risk: 'critical',
      recommended: 'grace',
      mutation: true,
    })
    expect(requiredStepUp('containers.restore_elsewhere', recommendedPolicy())).toEqual({
      action: 'containers.restore_elsewhere',
      mode: 'grace',
      graceMinutes: 5,
    })
    expect(stepUpActionForRoute('POST', '/api/v1/cells/:cellId/declare-lost')).toMatchObject({
      id: 'cells.declare_lost',
      category: 'destructive',
      risk: 'critical',
      recommended: 'grace',
      mutation: true,
    })
    expect(requiredStepUp('cells.declare_lost', recommendedPolicy())).toEqual({
      action: 'cells.declare_lost',
      mode: 'grace',
      graceMinutes: 5,
    })
    // Reactivation (LOST -> ACTIVE/DRAINING) stays on the generic status action.
    expect(stepUpActionForRoute('PUT', '/api/v1/cells/:cellId/status')).toMatchObject({
      id: 'cells.status.set',
      category: 'operations',
    })
  })

  it('protects the secret-returning team notification routes like the installation siblings', () => {
    // Create returns a generated signing secret once and rotate-secret
    // replaces it, in both scopes: every one of these routes must resolve
    // to Recommended `grace`, in a grace category, at medium risk.
    for (const [method, route, id, category] of [
      ['POST', '/api/v1/notifications/channels', 'notifications.channel.create', 'installation'],
      [
        'POST',
        '/api/v1/notifications/channels/:channelId/rotate-secret',
        'notifications.channel.rotate_secret',
        'installation',
      ],
      [
        'POST',
        '/api/v1/teams/:teamId/notifications/channels',
        'teams.notification_channel.create',
        'secrets',
      ],
      [
        'POST',
        '/api/v1/teams/:teamId/notifications/channels/:channelId/rotate-secret',
        'teams.notification_channel.rotate_secret',
        'secrets',
      ],
    ] as const) {
      expect(stepUpActionForRoute(method, route), route).toMatchObject({
        id,
        category,
        risk: 'medium',
        recommended: 'grace',
        mutation: true,
      })
      expect(requiredStepUp(id, recommendedPolicy())?.mode, id).toBe('grace')
      // A stored policy that predates the action takes the Recommended mode.
      expect(effectivePolicy({ actions: {} }).actions[id], id).toBe('grace')
    }
    // Recovery reads of the same secrets are critical, non-mutation sensitive
    // reads: Recommended grace, but never mistaken for a routine channel read.
    for (const [method, route, id, category] of [
      [
        'POST',
        '/api/v1/notifications/channels/:channelId/reveal-secret',
        'notifications.channel.reveal_secret',
        'sensitive_reads',
      ],
      [
        'POST',
        '/api/v1/teams/:teamId/notifications/channels/:channelId/reveal-secret',
        'teams.notification_channel.reveal_secret',
        'sensitive_reads',
      ],
    ] as const) {
      expect(stepUpActionForRoute(method, route), route).toMatchObject({
        id,
        category,
        risk: 'critical',
        recommended: 'grace',
        mutation: false,
      })
      expect(requiredStepUp(id, recommendedPolicy())?.mode, id).toBe('grace')
    }
    // The team routes that return no secret stay routine under Recommended.
    for (const id of [
      'teams.notification_channel.update',
      'teams.notification_channel.delete',
      'teams.notification_channel.test',
    ]) {
      expect(stepUpAction(id), id).toMatchObject({ category: 'teams', recommended: 'off' })
      expect(requiredStepUp(id, recommendedPolicy()), id).toBeNull()
    }
  })

  it('binds only registered routes, each to exactly one action', () => {
    const seen = new Map<string, string>()
    for (const action of STEP_UP_ACTIONS) {
      for (const route of action.routes) {
        expect(registered.has(route), `${action.id}: ${route}`).toBe(true)
        expect(seen.get(route), route).toBeUndefined()
        seen.set(route, action.id)
      }
    }
    // Exemptions must keep matching a registered mutation and say why.
    for (const { route, reason } of STEP_UP_EXEMPT_ROUTES) {
      expect(registered.has(route), route).toBe(true)
      expect(seen.has(route), route).toBe(false)
      expect(reason.length).toBeGreaterThan(20)
    }
  })

  it('uses unique, well-formed ids and known categories', () => {
    const ids = STEP_UP_ACTIONS.map((a) => a.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const action of STEP_UP_ACTIONS) {
      expect(action.id).toMatch(/^[a-z0-9_]+(\.[a-z0-9_]+)+$/)
      expect(Object.keys(STEP_UP_CATEGORIES)).toContain(action.category)
      expect(action.label.length).toBeGreaterThan(5)
      expect(stepUpAction(action.id)).toBe(action)
    }
  })

  it('registers the always-protected and auth action ids, reserving those without routes', () => {
    for (const id of ALWAYS_PROTECTED) {
      const action = stepUpAction(id)
      expect(action?.alwaysProtected, id).toBe(true)
      expect(action?.recommended, id).toBe('grace')
    }
    expect(STEP_UP_ACTIONS.filter((a) => a.alwaysProtected).map((a) => a.id)).toEqual(
      ALWAYS_PROTECTED
    )
    for (const id of ['cli_auth.approve', 'api_keys.create', 'mcp.consent.approve'])
      expect(stepUpAction(id)?.routes.length, id).toBeGreaterThan(0)
    expect(stepUpAction('auth.policy.update')?.routes).toEqual(['PUT /api/v1/auth/step-up/policy'])
    const reserved = STEP_UP_ACTIONS.filter((a) => a.routes.length === 0).map((a) => a.id)
    expect(reserved.sort()).toEqual(['backups.restore'])
    // The console's updater proxy is not a plane route; its step-up hooks are.
    expect(stepUpAction('installation.update.start')?.routes).toEqual([
      'POST /api/v1/system/update/start',
    ])
    expect(stepUpAction('installation.update_channel.set')?.routes).toEqual([
      'POST /api/v1/system/update/channel',
    ])
    expect(stepUpAction('installation.edge_mode.set')?.routes).toEqual([
      'POST /api/v1/system/update/edge-mode',
    ])
    expect(stepUpAction('installation.scale_zero.set')?.routes).toEqual([
      'POST /api/v1/system/update/scale-zero',
    ])
    expect(stepUpAction('installation.extension.install')?.routes).toEqual([
      'POST /api/v1/system/update/extensions/install',
    ])
    expect(stepUpAction('installation.extension.upgrade')?.routes).toEqual([
      'POST /api/v1/system/update/extensions/upgrade',
    ])
    expect(stepUpAction('installation.extension.remove')?.routes).toEqual([
      'POST /api/v1/system/update/extensions/remove',
    ])
  })

  it('resolves ids from the matched route template, never from parameter values', async () => {
    const probe = new Hono()
    const seen: (string | undefined)[] = []
    const template = '/api/v1/cells/:cellId/teams/:teamId/workers/:name'
    probe.use('/api/v1/*', async (c, next) => {
      seen.push(stepUpActionOf(c)?.id)
      await next()
    })
    probe.delete(template, (c) => c.body(null, 204))
    probe.delete(`${template}/secrets/:key`, (c) => c.body(null, 204))
    probe.patch(template, (c) => c.body(null, 204))
    probe.post('/api/v1/members/:login/rotate', (c) => c.body(null, 204))
    // Values that spell other resources or action-looking segments.
    await probe.request('/api/v1/cells/members/teams/api-keys/workers/secrets', {
      method: 'DELETE',
    })
    await probe.request('/api/v1/cells/c/teams/t/workers/delete/secrets/rotate', {
      method: 'DELETE',
    })
    await probe.request('/api/v1/cells/backups/teams/auth/workers/api-keys', { method: 'PATCH' })
    await probe.request('/api/v1/members/delete/rotate', { method: 'POST' })
    expect(seen).toEqual([
      'workers.delete',
      'workers.secret.delete',
      'workers.update',
      'members.credential.rotate',
    ])
    expect(stepUpActionForRoute('HEAD', '/api/v1/audit-events')?.id).toBe('audit.read')
    expect(stepUpActionForRoute('GET', '/api/v1/teams')).toBeUndefined()
  })

  it('serves the catalog grouped by category', () => {
    const body = stepUpCatalogBody()
    expect(body.categories.map((c) => c.id)).toEqual(Object.keys(STEP_UP_CATEGORIES))
    expect(body.categories.flatMap((c) => c.actions).length).toBe(STEP_UP_ACTIONS.length)
    const actions = body.categories.flatMap((c) => c.actions)
    expect(actions.find((a) => a.id === 'auth.mfa.enroll')).toMatchObject({
      reserved: false,
      alwaysProtected: true,
      risk: 'critical',
    })
    expect(actions.find((a) => a.id === 'backups.restore')).toMatchObject({
      reserved: true,
      alwaysProtected: false,
      risk: 'critical',
    })
  })
})

describe('step-up presets', () => {
  it('Recommended matches the design table: listed actions grace, everything else off', () => {
    const modes = presetModes('recommended')
    const grace = new Set([...ALWAYS_PROTECTED, ...RECOMMENDED_GRACE])
    for (const id of grace) expect(modes[id], id).toBe('grace')
    // Additions beyond the table are deliberate: they are equally sensitive
    // (tokens, credentials, irreversible deletes, installation-wide config).
    const additions = STEP_UP_ACTIONS.filter((a) => modes[a.id] === 'grace' && !grace.has(a.id))
    for (const action of additions)
      expect(['identity', 'destructive', 'secrets', 'installation', 'sensitive_reads']).toContain(
        action.category
      )
    for (const action of STEP_UP_ACTIONS)
      if (modes[action.id] !== 'grace') expect(modes[action.id], action.id).toBe('off')
    expect(modes['workers.deploy']).toBe('off')
    expect(modes['teams.create']).toBe('off')
  })

  it('Strict puts every mutation in grace; Off keeps only always-protected actions', () => {
    const strict = presetModes('strict')
    const off = presetModes('off')
    for (const action of STEP_UP_ACTIONS) {
      if (action.mutation) expect(strict[action.id], action.id).toBe('grace')
      else expect(strict[action.id], action.id).toBe(action.recommended)
      expect(off[action.id], action.id).toBe(action.alwaysProtected ? 'grace' : 'off')
    }
  })

  it('names the preset an action map matches, or custom', () => {
    expect(presetOf(presetModes('recommended'))).toBe('recommended')
    expect(presetOf(presetModes('strict'))).toBe('strict')
    expect(presetOf(presetModes('off'))).toBe('off')
    expect(presetOf({ ...presetModes('recommended'), 'workers.deploy': 'always' })).toBe('custom')
  })
})

describe('step-up policy', () => {
  it('defaults to Recommended with a 5 minute grace window', () => {
    const policy = effectivePolicy()
    expect(policy).toEqual(recommendedPolicy())
    expect(policy).toMatchObject({
      requireEnrollment: 'off',
      signInRequired: true,
      graceMinutes: 5,
      memberBearerAllowed: false,
    })
    expect(Object.keys(policy.actions).length).toBe(STEP_UP_ACTIONS.length)
  })

  it('merges a stored row: missing ids recommended, unknown ids dropped, protected clamped', () => {
    const policy = effectivePolicy({
      require_enrollment: 'admin',
      sign_in_required: false,
      grace_minutes: 15,
      member_bearer_allowed: true,
      actions: {
        'workers.deploy': 'always',
        'workers.delete': 'off',
        'auth.mfa.remove': 'off',
        'no.such.action': 'always',
        'members.create': 'bogus',
      },
    })
    expect(policy).toMatchObject({
      requireEnrollment: 'admin',
      signInRequired: false,
      graceMinutes: 15,
      memberBearerAllowed: true,
    })
    expect(policy.actions['workers.deploy']).toBe('always')
    expect(policy.actions['workers.delete']).toBe('off')
    expect(policy.actions['auth.mfa.remove']).toBe('grace')
    expect(policy.actions['members.create']).toBe('grace')
    expect(policy.actions['no.such.action']).toBeUndefined()
    // Out-of-range stored values fall back to defaults.
    expect(effectivePolicy({ grace_minutes: 0, require_enrollment: 'x' })).toMatchObject({
      graceMinutes: 5,
      requireEnrollment: 'off',
    })
  })

  it('validates the update body', () => {
    const ok = (v: unknown) => stepUpPolicyUpdateInput.safeParse(v).success
    expect(ok({})).toBe(true)
    expect(
      ok({ preset: 'strict', graceMinutes: 60, actions: { 'workers.deploy': 'always' } })
    ).toBe(true)
    expect(ok({ graceMinutes: 0 })).toBe(false)
    expect(ok({ graceMinutes: 61 })).toBe(false)
    expect(ok({ graceMinutes: 2.5 })).toBe(false)
    expect(ok({ preset: 'custom' })).toBe(false)
    expect(ok({ requireEnrollment: 'members' })).toBe(false)
    expect(ok({ actions: { 'workers.deploy': 'sometimes' } })).toBe(false)
    expect(ok({ extra: true })).toBe(false)
  })

  it('applies updates: omitted fields kept, preset resets before overrides', () => {
    const current = applyPolicyUpdate(recommendedPolicy(), {
      graceMinutes: 10,
      actions: { 'workers.deploy': 'always' },
    })
    if (!('policy' in current)) throw new Error('expected a policy')
    expect(current.policy.graceMinutes).toBe(10)
    expect(current.policy.actions['workers.deploy']).toBe('always')
    expect(current.policy.actions['workers.delete']).toBe('grace')

    const strict = applyPolicyUpdate(current.policy, {
      preset: 'strict',
      actions: { 'teams.create': 'off' },
    })
    if (!('policy' in strict)) throw new Error('expected a policy')
    expect(strict.policy.graceMinutes).toBe(10)
    expect(strict.policy.actions['workers.deploy']).toBe('grace')
    expect(strict.policy.actions['teams.create']).toBe('off')
    expect(presetOf(strict.policy.actions)).toBe('custom')

    // null resets one action to its Recommended mode.
    const reset = applyPolicyUpdate(strict.policy, { actions: { 'teams.create': null } })
    if (!('policy' in reset)) throw new Error('expected a policy')
    expect(reset.policy.actions['teams.create']).toBe(stepUpAction('teams.create')!.recommended)
  })

  it('rejects unknown ids and turning an always-protected action off', () => {
    const base = recommendedPolicy()
    expect(applyPolicyUpdate(base, { actions: { 'workers.nuke': 'grace' } })).toEqual({
      error: { code: 'OF_STEP_UP_UNKNOWN_ACTION', action: 'workers.nuke' },
    })
    for (const id of ALWAYS_PROTECTED) {
      expect(applyPolicyUpdate(base, { actions: { [id]: 'off' } })).toEqual({
        error: { code: 'OF_STEP_UP_ALWAYS_PROTECTED', action: id },
      })
      const always = applyPolicyUpdate(base, { actions: { [id]: 'always' } })
      expect('policy' in always && always.policy.actions[id]).toBe('always')
    }
    // The Off preset itself is allowed and keeps protected actions on.
    const off = applyPolicyUpdate(base, { preset: 'off' })
    expect('policy' in off && off.policy.actions['auth.policy.update']).toBe('grace')
  })

  it('builds an audit diff with action ids as values, capped with a total', () => {
    const before = recommendedPolicy()
    const after = {
      ...before,
      graceMinutes: 30,
      actions: presetModes('strict'),
    }
    const diff = policyDiff(before, after)
    expect(diff.settings).toEqual([{ field: 'graceMinutes', before: 5, after: 30 }])
    const changed = STEP_UP_ACTIONS.filter(
      (a) => before.actions[a.id] !== after.actions[a.id]
    ).length
    expect(diff.actionChangesTotal).toBe(changed)
    expect(diff.actionChanges.length).toBe(Math.min(changed, AUDIT_ACTION_CHANGES_MAX))
    expect(diff.actionChanges[0]).toEqual({
      action: expect.any(String),
      before: 'off',
      after: 'grace',
    })
    expect(policyDiff(before, before)).toEqual({
      settings: [],
      actionChanges: [],
      actionChangesTotal: 0,
    })
  })
})

describe('requiredStepUp', () => {
  const withModes = (actions: Record<string, StepUpMode>) => ({
    ...recommendedPolicy(),
    graceMinutes: 7,
    actions: { ...recommendedPolicy().actions, ...actions },
  })

  it('returns the mode and grace window, or null when nothing is required', () => {
    const policy = withModes({ 'workers.deploy': 'always', 'workers.delete': 'off' })
    expect(requiredStepUp('workers.deploy', policy)).toEqual({
      action: 'workers.deploy',
      mode: 'always',
      graceMinutes: 7,
    })
    expect(requiredStepUp('members.create', policy)).toEqual({
      action: 'members.create',
      mode: 'grace',
      graceMinutes: 7,
    })
    expect(requiredStepUp('workers.delete', policy)).toBeNull()
    expect(requiredStepUp('teams.create', policy)).toBeNull()
    expect(requiredStepUp('no.such.action', policy)).toBeNull()
  })

  it('never lets an always-protected action resolve to nothing', () => {
    const policy = withModes(Object.fromEntries(ALWAYS_PROTECTED.map((id) => [id, 'off'])))
    for (const id of ALWAYS_PROTECTED) expect(requiredStepUp(id, policy)?.mode, id).toBe('grace')
    const { actions: _drop, ...settings } = recommendedPolicy()
    expect(requiredStepUp('auth.mfa.enroll', { ...settings, actions: {} })?.mode).toBe('grace')
  })

  it('falls back to the Recommended mode for an id missing from the map', () => {
    const { actions: _drop, ...settings } = recommendedPolicy()
    expect(requiredStepUp('workers.delete', { ...settings, actions: {} })?.mode).toBe('grace')
    expect(requiredStepUp('workers.deploy', { ...settings, actions: {} })).toBeNull()
  })
})

describe('step-up enforcement helpers', () => {
  const W = '/api/v1/cells/c1/teams/t1/workers/app'
  it('matches a resource against the route templates of its action only', () => {
    expect(stepUpResourceMatches('workers.delete', W)).toBe(true)
    expect(stepUpResourceTemplate(stepUpAction('workers.delete')!, W)).toBe(
      '/api/v1/cells/:cellId/teams/:teamId/workers/:name'
    )
    // A parameter matches exactly one segment.
    expect(stepUpResourceMatches('workers.delete', `${W}/extra`)).toBe(false)
    expect(stepUpResourceMatches('workers.delete', '/api/v1/cells/c1/teams/t1/workers/')).toBe(
      false
    )
    // Another action's path, and unknown ids, never match.
    expect(stepUpResourceMatches('workers.delete', `${W}/secrets/TOKEN`)).toBe(false)
    expect(stepUpResourceMatches('workers.secret.set', `${W}/secrets/TOKEN`)).toBe(true)
    expect(stepUpResourceMatches('no.such.action', W)).toBe(false)
  })

  it('exempts only the actions whose handlers check an inline proof', () => {
    for (const id of INLINE_PROOF_ACTIONS) expect(stepUpAction(id), id).toBeDefined()
    expect([...INLINE_PROOF_ACTIONS].sort()).toEqual([
      'auth.mfa.remove',
      'auth.recovery_codes.regenerate',
    ])
  })

  it('carries the challenge fields on the 403', () => {
    const err = new StepUpRequiredError('Confirm it', {
      action: 'workers.delete',
      label: 'Delete a worker',
      methods: ['passkey', 'totp'],
      mode: 'grace',
      resource: W,
    })
    expect(err.status).toBe(403)
    expect(err.errorCode).toBe('OF_STEP_UP_REQUIRED')
    expect(err.responseFields.methods).toEqual(['passkey', 'totp'])
    expect(STEP_UP_TOKEN.test('ofsu_' + 'a'.repeat(64))).toBe(true)
    expect(STEP_UP_TOKEN.test('ofsu_' + 'a'.repeat(63))).toBe(false)
  })
})

function split(route: string): [string, string] {
  const space = route.indexOf(' ')
  return [route.slice(0, space), route.slice(space + 1)]
}
