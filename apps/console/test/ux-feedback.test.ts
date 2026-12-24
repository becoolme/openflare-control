import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { en } from '~/locales/en'
import { defineComponent, h } from 'vue'
import Button from '~/components/ui/Button.vue'

/**
 * Regression coverage for the batched feedback fixes: every assertion names
 * the user-visible state the fix adds (a rendered error, a disabled control,
 * a retry affordance, or a state reset), so reverting a fix fails its test.
 */
const src = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf8')

describe('ux feedback: components', () => {
  it('shows advisory feed failures with a retry instead of hiding them', () => {
    const s = src('app/components/AdvisoryNotice.vue')
    expect(s).toContain('{ active, error, refresh, dismiss }')
    expect(s).toContain('data-advisory-feed-error')
    expect(s).toContain('retryFeed')
    // a feed-load failure is not an urgent alert: it must not compete with the
    // page's own role="alert" errors
    expect(s).toContain('role="status"')
  })

  it('does not report an install without an advisory feed as a feed failure', () => {
    const s = src('app/composables/useAdvisories.ts')
    expect(s).toContain("const FEED_NOT_CONFIGURED = 'Advisory feed is not configured'")
    expect(s).toContain('e.status === 503 && e.serverMessage === FEED_NOT_CONFIGURED')
  })

  it('blocks backup-settings save until the stored settings loaded', () => {
    const s = src('app/components/BackupSystemSettings.vue')
    expect(s).toContain('{ data, pending, error, refresh }')
    expect(s).toContain('settingsLoaded')
    expect(s).toContain('!settingsLoaded')
    expect(s).toContain(':label="t(\'backupSettings.loading\')"')
    expect(s).toContain('@click="refresh()">{{ t(\'common.retry\') }}</UiButton>')
  })

  it('invalidates a compose preview when any reviewed input changes', () => {
    const s = src('app/components/ComposeImportReview.vue')
    expect(s).toContain('watch([text, project, environment]')
    expect(s).toContain('resetReview()')
    // An edit made while the review request is in flight must not inherit
    // the revision returned for the previous text.
    expect(s).toContain("t('composeImport.inputChanged')")
  })

  it('renders a failed migration as an error, not a neutral note', () => {
    const s = src('app/components/D1Migrations.vue')
    expect(s).toContain("t('d1Migrations.statusApplied')")
    expect(s).toContain("op.status === 'FAILED'")
    expect(s).toContain("kind: 'unfinished'")
    expect(s).toContain("note?.kind === 'failed'")
    expect(s).toContain('tone="err"')
    expect(s).toContain('keypath="d1Migrations.lastAppliedOk"')
  })

  it('clears every transfer pending flag in finally and disables download while busy', () => {
    const s = src('app/components/D1Transfer.vue')
    for (const flag of ['exportPending', 'importPending', 'csvPending'])
      expect(s, flag).toMatch(new RegExp(`finally \\{[^}]*${flag}\\.value = false`))
    expect(s).toContain('const downloading = ref(false)')
    expect(s).toContain(':disabled="downloading"')
    expect(s).toContain("t('d1Transfer.downloading')")
  })

  it('keeps the paste .env dialog open and disables Cancel while saving', () => {
    const s = src('app/components/EnvVarsSecrets.vue')
    expect(s).toContain('pasteBusy')
    expect(s).toContain(':static="pasteBusy"')
    expect(s).toContain('function closePaste()')
    expect(s).toContain(':disabled="pasteBusy" @click="closePaste"')
  })

  it('marks stale stage logs after a silent poll failure', () => {
    const s = src('app/components/GitStageLogs.vue')
    expect(s).toContain('lastPollError')
    expect(s).toContain("t('gitStageLogs.pollFailed'")
  })

  it('reports hidden files excluded from an asset directory', () => {
    const s = src('app/components/WorkerAssetDirectory.vue')
    expect(s).toContain('excludedPaths')
    expect(s).toContain('workerAssets.excludedMany')
    expect(s).toContain('.well-known')
  })

  it('explains why applying a queue consumer did nothing', () => {
    const s = src('app/components/WorkerQueueConsumers.vue')
    expect(s).toContain("t('queueConsumers.notLoaded')")
    expect(src('app/locales/en.ts')).toContain('Queue list not loaded yet')
  })

  it('lets the workflow dialog retry loading workers without reopening', () => {
    const s = src('app/components/WorkflowSettings.vue')
    expect(s).toContain('async function loadWorkers()')
    expect(s).toContain('workflowSettings.loadWorkersFailed')
    expect(s).toContain('@click="loadWorkers"')
  })

  it('gives Load older a pending state and an error that keeps loaded rows', () => {
    const s = src('app/components/observability/LogsExplorer.vue')
    expect(s).toContain('const loadingMore = ref(false)')
    expect(s).toContain('loadMoreError')
    expect(s).toContain(':disabled="loadingMore"')
    expect(s).toContain("loadingMore ? t('common.loading') : t('ops.loadOlder')")
  })

  it('resets copy-body state per invocation and reports clipboard failure through useCopy', () => {
    const s = src('app/components/observability/LogsExplorer.vue')
    expect(s).toMatch(/async function loadInvocation[\s\S]{0,300}bodyCopied\.value = false/)
    expect(s).toContain("import { useCopy } from '~/composables/useCopy'")
    expect(s).toContain('const { copy } = useCopy()')
    expect(s).toContain('await copy(text)')
    expect(s).not.toContain('navigator.clipboard')
    expect(src('app/composables/useCopy.ts')).toContain("t('common.copyFailed')")
    expect(s).toContain('setTimeout(() => (bodyCopied.value = false), 3000)')
  })

  it('distinguishes palette loading/failure from no matches', () => {
    const s = src('app/components/shell/TopBar.vue')
    expect(s).toContain('paletteLoading')
    expect(s).toContain('paletteError')
    expect(s).toContain("t('topbar.loadingWorkers')")
    expect(s).toContain("t('topbar.workersLoadFailed')")
    expect(en['topbar.loadingWorkers']).toBe('Loading workers…')
    expect(en['topbar.workersLoadFailed']).toContain(
      "Couldn't load workers — pages are still available"
    )
  })

  it('shows the generated SQL when clipboard copy fails', () => {
    const s = src('app/components/D1InsertPanel.vue')
    expect(s).toContain('manualSql')
    expect(s).toContain("import { useCopy } from '~/composables/useCopy'")
    expect(s).toContain("t('d1Insert.manualSqlLabel')")
    expect(s).toContain('readonly')
    expect(s).toContain("await copy(sql, { success: t('d1Insert.sqlCopied') })")
    expect(s).not.toContain('navigator.clipboard')
  })

  it('reports clipboard failure on alarm copy buttons through useCopy', () => {
    const s = src('app/components/DoAlarmsView.vue')
    expect(s).toContain("import { useCopy } from '~/composables/useCopy'")
    expect(s).toContain('copyToClipboard(text)')
    expect(s).not.toContain('navigator.clipboard')
  })

  it('makes the installation dialog static while a save is pending', () => {
    const s = src('app/components/GitInstallations.vue')
    expect(s).toContain(':static="pending"')
    expect(s).toContain('@close="!pending && emit(\'cancel\')"')
  })

  it('clears the Saved indicator on any preview-settings edit', () => {
    const s = src('app/components/GitPreviews.vue')
    expect(s).toContain('@input="saved = false"')
    expect(s).toContain('@change="saved = false"')
  })

  it('routes copy-token through useCopy and offers reload after an initial load failure', () => {
    const s = src('app/components/SecurityApiKeys.vue')
    expect(s).toContain("import { useCopy } from '~/composables/useCopy'")
    expect(s).toContain("await copy(createdToken.value, { success: t('apiKeys.copied') })")
    expect(s).not.toContain('navigator.clipboard')
    expect(src('app/composables/useCopy.ts')).toContain("t('common.copyFailed')")
    expect(s).toContain('async function loadAll()')
    expect(s).toContain('initialLoadFailed')
    expect(s).toContain('@click="loadAll"')
  })

  it('explains why the settings group switcher is disabled while dirty', () => {
    const s = src('app/components/RuntimeSettings.vue')
    expect(src('app/locales/en.ts')).toContain('Save or discard changes first')
    expect(s).toContain(':title="dirty ? t(\'runtimeSettings.saveOrDiscard\') : undefined"')
  })

  it('keeps the last chart on a failed history refresh, with a retry', () => {
    const s = src('app/components/ResourceMetricHistory.vue')
    expect(s).toContain('error && !latest')
    expect(s).toContain("t('resourceHistory.refreshError')")
    expect(src('app/locales/en.ts')).toContain(
      "Couldn't refresh history — showing the last loaded chart."
    )
  })

  it('confirms a saved team role, a removal and a revoke', () => {
    const s = src('app/components/TeamMembers.vue')
    expect(s).toContain("t('teamMembers.roleSaved'")
    expect(s).toContain("t('teamMembers.removed'")
    expect(s).toContain("t('teamMembers.revokedAll'")
    expect(en['teamMembers.roleSaved']).toContain('Role saved for')
    expect(en['teamMembers.removed']).toContain('Removed {name} from')
    expect(en['teamMembers.revokedAll']).toContain('Revoked all access for')
    expect(s).toContain('role="status" class="tm-note"')
  })

  it('shows related-containers failures instead of hiding the card', () => {
    const s = src('app/components/WorkerRelatedContainers.vue')
    expect(s).toContain('async function loadRelated()')
    expect(s).toContain('data-related-containers-error')
    expect(s).toContain("t('workerRelatedContainers.loadError', { error })")
    expect(src('app/locales/en.ts')).toContain('Could not load related containers: {error}')
  })
})

describe('ux feedback: pages', () => {
  it('disables alert rule toggle/delete while pending and skips refresh on a guarded run', () => {
    const s = src('app/pages/alerts.vue')
    expect(s.match(/:disabled="action\.pending\.value"/g)?.length).toBeGreaterThanOrEqual(2)
    // Disabled only: a shared loading prop would spin every row at once.
    expect(s).not.toContain(':loading="action.pending.value" @click="toggle(r)"')
    expect(s.match(/if \(done !== undefined\) await refreshRules\(\)/g)).toHaveLength(1)
    const deleteFlow = s.slice(s.indexOf('async function confirmRemoveRule()'))
    expect(deleteFlow).toContain('if (done === undefined) return')
    expect(deleteFlow).toContain('await refreshRules()')
  })

  it('reports a failed one-time key copy instead of claiming success', () => {
    const s = src('app/pages/api-keys.vue')
    expect(s).toContain("import { useCopy } from '~/composables/useCopy'")
    expect(s).toMatch(
      /if \(!\(await copy\(createdToken\.value\)\)\) \{[\s\S]{0,100}copied\.value = false/
    )
    expect(src('app/composables/useCopy.ts')).toContain("t('common.copyFailed')")
  })

  it('blocks app-settings save while the volume count is unknown', () => {
    const s = src('app/pages/apps/[name]/settings.vue')
    expect(s).toContain('volumeCount = ref<number | null>(null)')
    expect(s).toContain("t('appSettings.volumeCountPending')")
    expect(s).toContain('async function loadVolumeCount()')
    expect(s).toContain("t('appSettings.loadingVolumeCount')")
    expect(s).toContain('if (path === apiPath.value) volumeCount.value = count')
    expect(s).toContain(':disabled="action.pending.value || volumeCount === null"')
  })

  it('explains a missing cell/team instead of silently ignoring Create app', () => {
    const s = src('app/pages/apps/new.vue')
    expect(s.match(/appsNew\.selectCellTeamFirst/g)?.length).toBeGreaterThanOrEqual(4)
    expect(s).toContain(':disabled="action.pending.value || !activeCell || !team"')
  })

  it('keeps create-app dependency fetch failures retryable', () => {
    const s = src('app/pages/apps/new.vue')
    expect(s).toContain('data-build-settings-error')
    expect(s).toContain('data-projects-error')
    expect(s).toContain('data-templates-error')
    expect(s).toContain('refreshBuildSettings')
    expect(s).toContain('refreshProjects')
    expect(s).toContain('refreshTemplates')
    // A failed official-template probe must not be read as an empty template
    // list that silently switches the wizard to catalog/custom mode.
    expect(s).toContain(
      "if (officialPending || officialError || catalogPending || mode.value !== 'template') return"
    )
  })

  it('shows backup columns as Unavailable until backups actually loaded', () => {
    const s = src('app/pages/apps/[name]/volumes.vue')
    expect(s).toContain('backupsLoaded')
    expect(s).toContain('backupsError')
    expect(s).toContain("t('appVolumes.unavailable')")
    expect(s).toMatch(/backupsLoaded\s*\?\s*'—'\s*:\s*t\('appVolumes\.unavailable'\)/)
  })

  it('puts a Retry button next to the apps list error', () => {
    const s = src('app/pages/apps/index.vue')
    expect(s).toContain('{ data, pending, error, refresh }')
    expect(s).toContain('@click="refresh()">{{ t(\'common.retry\') }}</UiButton>')
  })

  it('surfaces a team-list failure next to the registry team selector', () => {
    const s = src('app/pages/apps/registry-credentials.vue')
    expect(s).toContain('teamsError')
    expect(s).toContain('async function loadTeams()')
    expect(s).toContain("t('registryCredentials.teamsError'")
  })

  it('keeps loaded audit events when an export fails, and disables exports in flight', () => {
    const s = src('app/pages/audit.vue')
    expect(s).toContain('const exportError = ref')
    expect(s).toContain('const exportPending = ref(false)')
    expect(s).toContain('exportError.value = e instanceof Error')
    expect(s).toContain(':disabled="exportPending"')
    expect(s).not.toContain(
      "async function exportAudit(format: 'csv' | 'json') {\n  error.value = null"
    )
  })

  it('records worker/run fetch failures and keeps loaded runs on a failed refresh', () => {
    const s = src('app/pages/browser-run.vue')
    expect(s).toContain('workersError')
    expect(s).toContain('runsError')
    expect(s).toContain('async function loadAllWorkers')
    // Only a cell/team switch may clear the runs, never a failed refresh.
    const refreshRuns = s.slice(
      s.indexOf('async function refreshRuns'),
      s.indexOf('[activeCell, activeTeam],')
    )
    expect(refreshRuns).toContain('runsError.value = e instanceof Error')
    expect(refreshRuns).not.toContain('browserRuns.value = []')
  })

  it('disables Deny while an approval is in flight', () => {
    const s = src('app/pages/cli-auth.vue')
    expect(s).toMatch(/variant="secondary" :disabled="action\.pending\.value \|\| !!finished"/)
    expect(s).toContain('if (action.pending.value || finished.value) return')
  })

  it('shows a retryable load error and a schema error on the D1 detail page', () => {
    const s = src('app/pages/d1/[db].vue')
    expect(s).toContain('loadError')
    expect(s).toContain("t('d1db.loadFailedTitle')")
    expect(src('app/locales/en.ts')).toContain('Database could not be loaded')
    expect(s).toContain('schemaError')
    expect(s).toContain('schemaError.value = opFailure(op, t)')
  })

  it('marks failed D1 stats unavailable, partial and retryable', () => {
    const list = src('app/pages/d1/index.vue')
    expect(list).toContain('failedStats')
    expect(list).toContain('data-d1-stats-error')
    expect(list).toContain("t('common.unavailable')")
    expect(list).toContain("t('d1.foot.partialStats'")
    expect(list).toContain("t('d1.statsTruncated'")
    const detail = src('app/pages/d1/[db].vue')
    expect(detail).toContain('statsError')
    expect(detail).toContain('data-d1-stats-error')
    expect(detail).toContain('d1db.statsUnavailable')
  })

  it('marks failed per-class stats as unavailable instead of waiting forever', () => {
    const s = src('app/pages/durable-objects/index.vue')
    expect(s).toContain('failedStats')
    expect(s).toContain("t('doList.statsUnavailable')")
    expect(src('app/locales/en.ts')).toContain("'stats unavailable'")
  })

  it('reports clipboard failure on Durable Object copy buttons through useCopy', () => {
    const s = src('app/pages/durable-objects/[class].vue')
    expect(s).toContain("import { useCopy } from '~/composables/useCopy'")
    expect(s).toContain('copyToClipboard(text)')
    expect(s).not.toContain('navigator.clipboard')
    expect(s).not.toContain('Select the text and copy it manually')
  })
})

describe('UiButton link branches honour disabled/loading', () => {
  const NuxtLink = defineComponent({
    inheritAttrs: false,
    props: { to: { type: [String, Object], required: true } },
    setup(props, { slots, attrs }) {
      return () => h('a', { ...attrs, href: String(props.to), 'data-link': '' }, slots.default?.())
    },
  })
  const global = { components: { NuxtLink } }

  it('shows busy state on a loading link', () => {
    const wrapper = mount(Button, {
      props: { to: '/storage', loading: true },
      slots: { default: 'Go' },
      global,
    })
    expect(wrapper.attributes('aria-busy')).toBe('true')
    expect(wrapper.find('.btn-spin').exists()).toBe(true)
    expect(wrapper.classes()).toContain('is-loading')
  })

  it('blocks a disabled link click (handler not run, navigation prevented)', () => {
    const onClick = vi.fn()
    const wrapper = mount(Button, {
      props: { to: '/storage', disabled: true },
      attrs: { onClick },
      slots: { default: 'Go' },
      global,
    })
    expect(wrapper.attributes('aria-disabled')).toBe('true')
    const event = new MouseEvent('click', { bubbles: true, cancelable: true })
    wrapper.element.dispatchEvent(event)
    expect(onClick).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
  })

  it('runs an async link handler once while busy', async () => {
    let done!: () => void
    const onClick = vi.fn(() => new Promise<void>((r) => (done = r)))
    const wrapper = mount(Button, {
      props: { href: 'https://example.invalid/plain' },
      attrs: { onClick },
      slots: { default: 'Go' },
      global,
    })
    const event = () => new MouseEvent('click', { bubbles: true, cancelable: true })
    wrapper.element.dispatchEvent(event())
    wrapper.element.dispatchEvent(event())
    expect(onClick).toHaveBeenCalledTimes(1)
    done()
    await new Promise((r) => setTimeout(r, 0))
  })

  it('still forwards clicks on an enabled link', () => {
    const onClick = vi.fn()
    const wrapper = mount(Button, {
      props: { to: '/storage' },
      attrs: { onClick },
      slots: { default: 'Go' },
      global,
    })
    const event = new MouseEvent('click', { bubbles: true, cancelable: true })
    wrapper.element.dispatchEvent(event)
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})
