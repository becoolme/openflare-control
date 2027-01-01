import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { defineComponent, h } from 'vue'
import OperatorSetup from '~/components/OperatorSetup.vue'
import GitDeploymentSummary from '~/components/GitDeploymentSummary.vue'
import WorkerGitDeploy from '~/components/WorkerGitDeploy.vue'
import Badge from '~/components/ui/Badge.vue'
import Button from '~/components/ui/Button.vue'
import type {
  GitConnectionInfo,
  GitDeploymentJobInfo,
  GitInstallationInfo,
  GitRepositoryBindingInfo,
} from '~/composables/useConsoleApi'
import { en } from '~/locales/en'
import { zhCN } from '~/locales/zh-CN'
import {
  gitBindingValidationKey,
  gitDeploymentCancelRequested,
  gitDeploymentError,
  gitDeploymentTone,
  isTerminalGitDeploymentStatus,
  isValidGitBranchName,
  isValidGitRepository,
  isValidGitRootDirectory,
  isValidProviderRepository,
  normalizeGitBindingDraft,
  shortCommitSha,
  validateGitBindingDraft,
} from '~/utils/gitDeploy'

const installation: GitInstallationInfo = {
  installationId: '12345',
  appId: '777',
  accountLogin: 'openflare-test',
  accountType: 'Organization',
  status: 'ACTIVE',
  privateKeySecretRef: 'env-file:GITHUB_APP_PRIVATE_KEY_FILE',
  webhookSecretRef: 'env-file:GITHUB_WEBHOOK_SECRET_FILE',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  bindings: 1,
}

const binding: GitRepositoryBindingInfo = {
  revision: 'rev-1',
  bindingId: 'gb1234567890123456789012',
  installationId: installation.installationId,
  teamId: 'team',
  cellId: 'cell',
  workerId: 'team:worker',
  workerName: 'worker',
  repositoryOwner: 'openflare-test',
  repositoryName: 'demo',
  repository: 'openflare-test/demo',
  branch: 'main',
  rootDirectory: 'apps/worker',
  installCommand: 'pnpm install --frozen-lockfile',
  buildCommand: 'pnpm build',
  status: 'ACTIVE',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
}

const job: GitDeploymentJobInfo = {
  deploymentId: 'gd1234567890123456789012',
  bindingId: binding.bindingId,
  deliveryId: 'delivery-1',
  installationId: installation.installationId,
  teamId: 'team',
  cellId: 'cell',
  workerId: 'team:worker',
  workerName: 'worker',
  repositoryOwner: binding.repositoryOwner,
  repositoryName: binding.repositoryName,
  repository: binding.repository,
  branch: binding.branch,
  ref: 'refs/heads/main',
  commitSha: '0123456789abcdef0123456789abcdef01234567',
  beforeCommitSha: null,
  actorLogin: 'octocat',
  rootDirectory: binding.rootDirectory,
  installCommand: binding.installCommand,
  buildCommand: binding.buildCommand,
  status: 'FAILED',
  errorCode: 'BUILD_FAILED',
  errorMessage: 'pnpm build exited 1',
  artifactDigest: null,
  versionId: null,
  planeRevision: null,
  logRef: null,
  metadata: {},
  runnerId: 'runner-a',
  attemptCount: 1,
  supersededByDeploymentId: null,
  createdAt: '2026-01-03T00:00:00.000Z',
  claimedAt: '2026-01-03T00:01:00.000Z',
  finishedAt: '2026-01-03T00:02:00.000Z',
  updatedAt: '2026-01-03T00:02:00.000Z',
}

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
    OperatorSetup,
    NuxtLink,
    UiBadge: Badge,
    UiButton: Button,
    GitDeploymentSummary,
  },
}

function mountManager(props: Record<string, unknown> = {}, options: { attachTo?: Element } = {}) {
  return mount(WorkerGitDeploy, {
    ...options,
    props: {
      installations: [installation],
      binding: null,
      latestJob: null,
      loading: false,
      unavailable: false,
      error: null,
      pending: false,
      editing: false,
      installationId: installation.installationId,
      repository: '',
      branch: 'main',
      rootDirectory: '.',
      installCommand: '',
      buildCommand: '',
      ...props,
    },
    global,
  })
}

describe('git deploy validation and formatting', () => {
  it('accepts the plane repository shape owner/repo only', () => {
    expect(isValidGitRepository('openflare-test/demo.worker')).toBe(true)
    expect(isValidGitRepository('openflare-test')).toBe(false)
    expect(isValidGitRepository('openflare-test/demo/extra')).toBe(false)
    expect(isValidGitRepository('-bad/demo')).toBe(false)
    expect(isValidGitRepository('openflare-test/..')).toBe(false)
  })

  it('mirrors the plane branch and root-directory constraints', () => {
    expect(isValidGitBranchName('main')).toBe(true)
    expect(isValidGitBranchName('release/2026-01')).toBe(true)
    expect(isValidGitBranchName('bad branch')).toBe(false)
    expect(isValidGitBranchName('release//x')).toBe(false)
    expect(isValidGitRootDirectory('.')).toBe(true)
    expect(isValidGitRootDirectory('apps/worker')).toBe(true)
    expect(isValidGitRootDirectory('../worker')).toBe(false)
    expect(isValidGitRootDirectory('/worker')).toBe(false)
  })

  it('validates required fields and normalizes empty commands to null', () => {
    const draft = {
      installationId: installation.installationId,
      repository: ' openflare-test/demo ',
      branch: ' main ',
      rootDirectory: ' ',
      watchPaths: ' packages/shared/**,docs/** ',
      installCommand: ' ',
      buildCommand: 'pnpm build',
    }
    expect(validateGitBindingDraft(draft)).toBeNull()
    expect(normalizeGitBindingDraft(draft)).toEqual({
      installationId: installation.installationId,
      repository: 'openflare-test/demo',
      branch: 'main',
      rootDirectory: '.',
      watchPaths: ['packages/shared/**', 'docs/**'],
      installCommand: null,
      buildCommand: 'pnpm build',
    })
    expect(validateGitBindingDraft({ ...draft, installationId: '' })).toBe('installationRequired')
    expect(validateGitBindingDraft({ ...draft, repository: 'bad' })).toBe('invalidRepository')
  })

  it('maps structural binding validation errors into both locale catalogs', () => {
    const errors = [
      'installationRequired',
      'connectionRequired',
      'invalidRepository',
      'invalidBranch',
      'invalidRootDirectory',
      'tooManyWatchPaths',
      'invalidWatchPath',
      'installCommandTooLong',
      'buildCommandTooLong',
    ] as const
    for (const error of errors) {
      const key = gitBindingValidationKey(error) as keyof typeof en
      expect(en[key], key).toBeTruthy()
      expect(zhCN[key], key).toBeTruthy()
    }
    expect(zhCN[gitBindingValidationKey('invalidRepository') as keyof typeof zhCN]).toBe(
      '\u4ed3\u5e93\u65e0\u6548\u3002'
    )
  })

  it('maps deployment status, commit and error for compact display', () => {
    expect(gitDeploymentTone('SUCCEEDED')).toBe('ok')
    expect(gitDeploymentTone('FAILED')).toBe('err')
    expect(gitDeploymentTone('QUEUED')).toBe('warn')
    expect(gitDeploymentTone('BUILDING')).toBe('info')
    expect(gitDeploymentTone('SKIPPED')).toBe('neu')
    expect(shortCommitSha(job.commitSha)).toBe('0123456')
    expect(gitDeploymentError(job)).toBe('BUILD_FAILED: pnpm build exited 1')
  })

  it('mirrors the plane terminal status set and cancel-requested semantics', () => {
    for (const terminal of ['SUCCEEDED', 'FAILED', 'SUPERSEDED', 'CANCELED', 'SKIPPED']) {
      expect(isTerminalGitDeploymentStatus(terminal)).toBe(true)
    }
    for (const active of ['QUEUED', 'CLONING', 'BUILDING', 'UPLOADING', 'DEPLOYING', 'VERIFYING']) {
      expect(isTerminalGitDeploymentStatus(active)).toBe(false)
    }
    const executing = { ...job, status: 'BUILDING' as const, cancelRequestedAt: null }
    expect(gitDeploymentCancelRequested(executing)).toBe(false)
    expect(
      gitDeploymentCancelRequested({ ...executing, cancelRequestedAt: '2026-01-03T00:01:30.000Z' })
    ).toBe(true)
    // a terminal job never shows the request marker even if the column is set
    expect(
      gitDeploymentCancelRequested({
        ...job,
        status: 'CANCELED',
        cancelRequestedAt: '2026-01-03T00:01:30.000Z',
      })
    ).toBe(false)
    // jobs from older planes lack the additive fields entirely
    const legacy = { ...executing }
    delete (legacy as Record<string, unknown>).cancelRequestedAt
    expect(gitDeploymentCancelRequested(legacy)).toBe(false)
  })
})

describe('GitDeploymentSummary', () => {
  it('renders status, short commit, repository, error and timestamps', () => {
    const wrapper = mount(GitDeploymentSummary, { props: { job }, global })
    expect(wrapper.text()).toContain('FAILED')
    expect(wrapper.text()).toContain('0123456')
    expect(wrapper.text()).toContain('openflare-test/demo · main')
    expect(wrapper.text()).toContain('BUILD_FAILED: pnpm build exited 1')
    expect(wrapper.text()).toContain('Created')
    expect(wrapper.text()).toContain('Started')
    expect(wrapper.text()).toContain('Finished')
  })

  it('renders labeled bounded stdout/stderr tails without calling them complete', () => {
    const wrapper = mount(GitDeploymentSummary, {
      props: {
        job: {
          ...job,
          metadata: {
            buildLogTail: {
              stdout: '<script>alert("x")</script>\nbuild done',
              stderr: 'compiler warning',
              outputTruncated: true,
              complete: false,
            },
          },
        },
      },
      global,
    })
    expect(wrapper.text()).toContain('Build output tail · partial · truncated')
    expect(wrapper.text()).toContain('stdout')
    expect(wrapper.text()).toContain('stderr')
    expect(wrapper.text()).not.toContain('complete log')
    const pres = wrapper.findAll('pre.build-log-tail')
    expect(pres).toHaveLength(2)
    expect(pres[0]!.text()).toContain('<script>alert("x")</script>')
    expect(pres[0]!.element.innerHTML).toContain('&lt;script&gt;')
  })

  it('renders an explicit omission marker and no tail when metadata omits output', () => {
    const wrapper = mount(GitDeploymentSummary, {
      props: {
        job: {
          ...job,
          metadata: {
            buildLogTail: { omitted: 'too-large' as const, outputTruncated: true, complete: false },
          },
        },
      },
      global,
    })
    expect(wrapper.text()).toContain('Build output tail · partial · truncated')
    expect(wrapper.text()).toContain('Output omitted')
    expect(wrapper.find('pre').exists()).toBe(false)

    const absent = mount(GitDeploymentSummary, { props: { job }, global })
    expect(absent.text()).not.toContain('Build output tail')
    const malformed = mount(GitDeploymentSummary, {
      props: { job: { ...job, metadata: { buildLogTail: {} } } },
      global,
    })
    expect(malformed.text()).not.toContain('Build output tail')
  })

  it('renders not-configured, empty and inline error states', () => {
    expect(
      mount(GitDeploymentSummary, { props: { job: null, unavailable: true }, global }).text()
    ).toContain('Not configured')
    expect(mount(GitDeploymentSummary, { props: { job: null }, global }).text()).toContain(
      'No deployments'
    )
    const errored = mount(GitDeploymentSummary, {
      props: { job, error: 'internal error' },
      global,
    })
    expect(errored.get('[role="alert"]').text()).toBe('internal error')
  })

  it('offers cancel only for nonterminal jobs and emits cancel', async () => {
    const queued = mount(GitDeploymentSummary, {
      props: { job: { ...job, status: 'QUEUED', finishedAt: null } },
      global,
    })
    const cancel = queued.findAll('button').find((button) => button.text() === 'Cancel')!
    expect(cancel).toBeDefined()
    await cancel.trigger('click')
    expect(queued.emitted('cancel')).toHaveLength(1)

    for (const status of ['CLONING', 'BUILDING', 'UPLOADING', 'DEPLOYING', 'VERIFYING'] as const) {
      const executing = mount(GitDeploymentSummary, {
        props: { job: { ...job, status, finishedAt: null } },
        global,
      })
      expect(executing.findAll('button').some((button) => button.text() === 'Cancel')).toBe(true)
    }

    for (const status of ['SUCCEEDED', 'FAILED', 'SUPERSEDED', 'CANCELED'] as const) {
      const terminal = mount(GitDeploymentSummary, {
        props: { job: { ...job, status } },
        global,
      })
      expect(terminal.findAll('button').some((button) => button.text() === 'Cancel')).toBe(false)
    }
  })

  it('shows the cancel requested marker instead of the button without hiding the status', () => {
    const wrapper = mount(GitDeploymentSummary, {
      props: {
        job: {
          ...job,
          status: 'BUILDING',
          finishedAt: null,
          cancelRequestedAt: '2026-01-03T00:01:30.000Z',
        },
      },
      global,
    })
    expect(wrapper.text()).toContain('BUILDING')
    expect(wrapper.text()).toContain('cancel requested')
    expect(wrapper.findAll('button').some((button) => button.text() === 'Cancel')).toBe(false)
  })

  it('disables cancel while an action is pending', () => {
    const wrapper = mount(GitDeploymentSummary, {
      props: { job: { ...job, status: 'QUEUED', finishedAt: null }, pending: true },
      global,
    })
    const cancel = wrapper.findAll('button').find((button) => button.text() === 'Cancel')!
    expect(cancel.attributes('disabled')).toBeDefined()
  })
})

describe('WorkerGitDeploy', () => {
  it('collapses an unbound worker to a not-connected row until Connect is clicked', async () => {
    const wrapper = mountManager()
    expect(wrapper.text()).toContain('GitHub deployments')
    expect(wrapper.text()).toContain('NOT CONNECTED')
    expect(wrapper.find('form[aria-label="Repository binding"]').exists()).toBe(false)
    expect(wrapper.find('input[placeholder="owner/repo"]').exists()).toBe(false)
    await wrapper.get('[data-test="git-connect"]').trigger('click')
    expect(wrapper.emitted('edit')).toHaveLength(1)
  })

  it('shows the connect form for an unbound worker once editing and emits save', async () => {
    const wrapper = mountManager({ editing: true })
    expect(wrapper.find('[data-test="git-connect"]').exists()).toBe(false)
    const cancel = wrapper.findAll('button').find((button) => button.text() === 'Cancel')!
    await cancel.trigger('click')
    expect(wrapper.emitted('cancel')).toHaveLength(1)
    expect(wrapper.text()).toContain('GitHub deployments')
    expect(wrapper.text()).not.toContain('Latest deployment')
    expect(wrapper.find('select').exists()).toBe(true)
    await wrapper.get('input[placeholder="owner/repo"]').setValue('openflare-test/demo')
    expect(wrapper.emitted('update:repository')).toEqual([['openflare-test/demo']])
    await wrapper.setProps({ repository: 'openflare-test/demo' })
    const connect = wrapper.findAll('button').find((button) => button.text() === 'Connect')!
    expect(connect.attributes('type')).toBe('submit')
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('save')).toHaveLength(1)
  })

  it('renders a binding without exposing secret installation fields', () => {
    const wrapper = mountManager({ binding, latestJob: job })
    expect(wrapper.text()).toContain('openflare-test/demo')
    expect(wrapper.text()).toContain('openflare-test')
    expect(wrapper.text()).toContain('apps/worker')
    expect(wrapper.text()).toContain('pnpm install --frozen-lockfile')
    expect(wrapper.text()).toContain('pnpm build')
    expect(wrapper.text()).toContain('BUILD_FAILED: pnpm build exited 1')
    expect(wrapper.text()).not.toContain('privateKeySecretRef')
    expect(wrapper.find('form[aria-label="Repository binding"]').exists()).toBe(false)
    expect(wrapper.get('[role="search"]').attributes('aria-label')).toBe('Build history')
    expect(wrapper.get('a[href="https://github.com/openflare-test/demo"]').exists()).toBe(true)
  })

  it('requires a second action to unbind a paused repository', async () => {
    const wrapper = mountManager({ binding: { ...binding, status: 'DISABLED' } })
    await wrapper.get('[data-test="git-unbind"]').trigger('click')
    expect(wrapper.emitted('unbind')).toBeUndefined()
    expect(wrapper.text()).toContain('delete its build variables')
    await wrapper.get('[data-test="git-unbind-confirm"]').trigger('click')
    expect(wrapper.emitted('unbind')).toEqual([['rev-1']])
  })

  it('captures the binding revision when unbind confirmation opens', async () => {
    const disabled = { ...binding, status: 'DISABLED' as const }
    const wrapper = mountManager({ binding: disabled })
    await wrapper.get('[data-test="git-unbind"]').trigger('click')
    // A background refresh while the confirmation is armed must not silently
    // retarget the pending confirmation to the newer revision.
    await wrapper.setProps({ binding: { ...disabled, revision: 'rev-2' } })
    await wrapper.get('[data-test="git-unbind-confirm"]').trigger('click')
    expect(wrapper.emitted('unbind')).toEqual([['rev-1']])
  })

  it('keeps the unbind confirmation open and refreshes its revision after 412', async () => {
    const disabled = { ...binding, status: 'DISABLED' as const }
    const wrapper = mountManager({ binding: disabled })
    await wrapper.get('[data-test="git-unbind"]').trigger('click')
    await wrapper.get('[data-test="git-unbind-confirm"]').trigger('click')
    expect(wrapper.emitted('unbind')).toEqual([['rev-1']])

    // The plane rejected the stale revision; the parent refreshed the binding
    // with a new repository, branch and revision before surfacing the error.
    const changed = {
      ...disabled,
      revision: 'rev-2',
      repository: 'openflare-test/renamed',
      repositoryName: 'renamed',
      branch: 'release',
    }
    await wrapper.setProps({
      binding: changed,
      error: 'Git binding changed. Reload before removing.',
      errorStatus: 412,
    })
    await flushPromises()
    expect(wrapper.find('[data-test="git-unbind-confirm"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('openflare-test/renamed')
    expect(wrapper.text()).toContain('Git binding changed. Reload before removing.')
    await wrapper.get('[data-test="git-unbind-confirm"]').trigger('click')
    expect(wrapper.emitted('unbind')).toEqual([['rev-1'], ['rev-2']])
  })

  it('closes an armed unbind confirmation when the binding is reconnected', async () => {
    const wrapper = mountManager({ binding: { ...binding, status: 'DISABLED' } })
    await wrapper.get('[data-test="git-unbind"]').trigger('click')
    expect(wrapper.find('[data-test="git-unbind-confirm"]').exists()).toBe(true)
    await wrapper.setProps({ binding: { ...binding, status: 'ACTIVE' } })
    expect(wrapper.find('[data-test="git-unbind-confirm"]').exists()).toBe(false)
  })

  it('closes the unbind confirmation after a non-precondition failure', async () => {
    const wrapper = mountManager({ binding: { ...binding, status: 'DISABLED' } })
    await wrapper.get('[data-test="git-unbind"]').trigger('click')
    await wrapper.get('[data-test="git-unbind-confirm"]').trigger('click')
    await wrapper.setProps({
      error: 'Finish active deployments and close previews first',
      errorStatus: 409,
    })
    await flushPromises()
    expect(wrapper.find('[data-test="git-unbind-confirm"]').exists()).toBe(false)
    expect(wrapper.get('[data-test="git-unbind"]').exists()).toBe(true)
  })

  it('emits edit and disconnect for an active binding', async () => {
    const wrapper = mountManager({ binding })
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Edit')!
      .trigger('click')
    expect(wrapper.emitted('edit')).toHaveLength(1)
    // The first Disconnect click only arms the inline confirmation naming
    // the repository/branch; nothing is emitted until it is confirmed.
    await wrapper.get('[data-test="git-disconnect"]').trigger('click')
    expect(wrapper.emitted('disconnect')).toBeUndefined()
    expect(wrapper.text()).toContain('Pause openflare-test/demo (main)?')
    expect(wrapper.text()).toContain('Pushes will stop deploying')
    // Cancel disarms without emitting.
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Cancel')!
      .trigger('click')
    expect(wrapper.emitted('disconnect')).toBeUndefined()
    expect(wrapper.find('[data-test="git-disconnect-confirm"]').exists()).toBe(false)
    // Re-arm and confirm: exactly one disconnect.
    await wrapper.get('[data-test="git-disconnect"]').trigger('click')
    await wrapper.get('[data-test="git-disconnect-confirm"]').trigger('click')
    expect(wrapper.emitted('disconnect')).toHaveLength(1)
  })

  it('does not leave an armed disconnect confirmation behind after the binding changes', async () => {
    const wrapper = mountManager({ binding })
    await wrapper.get('[data-test="git-disconnect"]').trigger('click')
    expect(wrapper.find('[data-test="git-disconnect-confirm"]').exists()).toBe(true)
    // A successful disconnect reports the DISABLED binding: the armed
    // confirmation must not survive into a later reconnect.
    await wrapper.setProps({ binding: { ...binding, status: 'DISABLED' as const } })
    expect(wrapper.find('[data-test="git-disconnect-confirm"]').exists()).toBe(false)
    await wrapper.setProps({ binding })
    expect(wrapper.find('[data-test="git-disconnect-confirm"]').exists()).toBe(false)
    expect(wrapper.get('[data-test="git-disconnect"]').exists()).toBe(true)
  })

  it('moves focus into the disconnect confirmation and back on Cancel and Escape', async () => {
    const wrapper = mountManager({ binding }, { attachTo: document.body })
    const disconnect = () => wrapper.get('[data-test="git-disconnect"]')
    const confirm = () => wrapper.get('[data-test="git-disconnect-confirm"]')
    ;(disconnect().element as HTMLElement).focus()
    await disconnect().trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(confirm().element)
    expect(wrapper.get('[role="status"]').text()).toContain('Pause openflare-test/demo (main)?')
    await wrapper.get('[data-test="git-disconnect-cancel"]').trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(disconnect().element)
    await disconnect().trigger('click')
    await flushPromises()
    await confirm().trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(wrapper.find('[data-test="git-disconnect-confirm"]').exists()).toBe(false)
    expect(document.activeElement).toBe(disconnect().element)
    expect(wrapper.emitted('disconnect')).toBeUndefined()
    wrapper.unmount()
  })

  it('disarms an armed disconnect confirmation when editing ends', async () => {
    const wrapper = mountManager({ binding, editing: true, repository: binding.repository })
    await wrapper.get('[data-test="git-disconnect"]').trigger('click')
    expect(wrapper.find('[data-test="git-disconnect-confirm"]').exists()).toBe(true)
    await wrapper.setProps({ editing: false })
    expect(wrapper.find('[data-test="git-disconnect-confirm"]').exists()).toBe(false)
    expect(wrapper.get('[data-test="git-disconnect"]').exists()).toBe(true)
  })

  it('shows per-field repository binding errors and does not emit an invalid save', async () => {
    const wrapper = mountManager({
      editing: true,
      repository: '',
      branch: '',
      rootDirectory: '../worker',
      installCommand: 'x'.repeat(1025),
      buildCommand: 'x'.repeat(1025),
    })
    await wrapper.get('form').trigger('submit')

    expect(wrapper.get('#git-repository-error').text()).toContain('owner/repo')
    expect(wrapper.get('#git-branch-error').text()).toContain('branch')
    expect(wrapper.get('#git-root-directory-error').text()).toContain(
      'repository-relative directory'
    )
    expect(wrapper.get('#git-install-command-error').text()).toContain('1024 characters')
    expect(wrapper.get('#git-build-command-error').text()).toContain('1024 characters')
    expect(wrapper.get('input[placeholder="owner/repo"]').attributes('aria-invalid')).toBe('true')
    expect(wrapper.emitted('save')).toBeUndefined()
  })

  it('shows the form while editing and emits cancel', async () => {
    const wrapper = mountManager({ binding, editing: true, repository: binding.repository })
    expect(wrapper.find('form').exists()).toBe(true)
    expect(wrapper.text()).toContain('Update')
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Cancel')!
      .trigger('click')
    expect(wrapper.emitted('cancel')).toHaveLength(1)
  })

  it('uses Connect for a disabled binding and emits reconnect', async () => {
    const disabled = { ...binding, status: 'DISABLED' as const }
    const wrapper = mountManager({ binding: disabled })
    const connect = wrapper.findAll('button').find((button) => button.text() === 'Connect')!
    await connect.trigger('click')
    expect(wrapper.emitted('reconnect')).toHaveLength(1)
    const editing = mountManager({ binding: disabled, editing: true })
    expect(editing.findAll('button').some((button) => button.text() === 'Update')).toBe(false)
    expect(editing.findAll('button').some((button) => button.text() === 'Connect')).toBe(true)
  })

  it('renders feature absence without a form and keeps server errors inline', () => {
    const unavailable = mountManager({ unavailable: true, installations: [] })
    expect(unavailable.text()).toContain('Not configured')
    expect(unavailable.find('form').exists()).toBe(false)
    const errored = mountManager({ error: 'repository branch is already bound to a worker' })
    expect(errored.get('[role="alert"]').text()).toBe(
      'repository branch is already bound to a worker'
    )
    const coded = mountManager({
      error: 'repository branch is already bound to a worker',
      errorCode: 'OF_GIT_REPOSITORY_BOUND',
    })
    expect(coded.get('[role="alert"] span.mono').text()).toBe('OF_GIT_REPOSITORY_BOUND')
  })

  it('links into installation settings when binding has nothing to select', () => {
    const empty = mountManager({ installations: [], installationId: '' })
    expect(empty.text()).toContain('No installations')
    expect(empty.get('a[href="/settings#github"]').text()).toBe('Add installation')
    expect(empty.find('form').exists()).toBe(false)

    const suspended = mountManager({
      installations: [{ ...installation, status: 'SUSPENDED' as const }],
      installationId: '',
    })
    expect(suspended.text()).toContain('No active installations')
    expect(suspended.get('a[href="/settings#github"]').text()).toBe('Manage installations')
    expect(suspended.find('form').exists()).toBe(false)
  })

  it('offers redeploy only for an active binding with a known commit', async () => {
    const withCommit = {
      ...binding,
      latestDeploymentId: job.deploymentId,
      latestCommitSha: job.commitSha,
    }
    const wrapper = mountManager({ binding: withCommit, latestJob: job })
    const redeploy = wrapper.findAll('button').find((button) => button.text() === 'Redeploy')!
    expect(redeploy).toBeDefined()
    await redeploy.trigger('click')
    expect(wrapper.emitted('redeploy')).toHaveLength(1)

    // no known commit: the plane would reject with COMMIT_UNKNOWN, so no button
    const noCommit = mountManager({ binding, latestJob: job })
    expect(noCommit.findAll('button').some((button) => button.text() === 'Redeploy')).toBe(false)

    // disabled binding: the plane rejects with BINDING_DISABLED, so no button
    const disabled = mountManager({
      binding: { ...withCommit, status: 'DISABLED' as const },
      latestJob: job,
    })
    expect(disabled.findAll('button').some((button) => button.text() === 'Redeploy')).toBe(false)
  })

  it('blocks redeploy but allows pausing with an inline explanation when installation is not active', async () => {
    const withCommit = {
      ...binding,
      latestDeploymentId: job.deploymentId,
      latestCommitSha: job.commitSha,
    }
    const suspended = { ...installation, status: 'SUSPENDED' as const }
    const wrapper = mountManager({
      installations: [suspended],
      binding: withCommit,
      latestJob: job,
    })
    expect(wrapper.text()).toContain('GitHub installation is not active.')

    const redeploy = wrapper.findAll('button').find((button) => button.text() === 'Redeploy')!
    const disconnect = wrapper.findAll('button').find((button) => button.text() === 'Pause')!
    expect(redeploy.attributes('disabled')).toBeDefined()
    expect(disconnect.attributes('disabled')).toBeUndefined()
    await redeploy.trigger('click')
    await disconnect.trigger('click')
    expect(wrapper.emitted('redeploy')).toBeUndefined()
    expect(wrapper.emitted('disconnect')).toBeUndefined()
  })

  it('forwards the summary cancel as cancelJob', async () => {
    const queued = { ...job, status: 'QUEUED' as const, finishedAt: null }
    const wrapper = mountManager({ binding, latestJob: queued })
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Cancel')!
      .trigger('click')
    expect(wrapper.emitted('cancelJob')).toHaveLength(1)
    expect(wrapper.emitted('cancel')).toBeUndefined()
  })
})

const gitlabConnection: GitConnectionInfo = {
  connectionId: 'gc0123456789abcdef01234567',
  provider: 'gitlab',
  displayName: 'Corp GitLab',
  baseUrl: 'https://gitlab.example.test',
  tokenUsername: null,
  hasAccessToken: true,
  status: 'ACTIVE',
  webhookPath: '/webhooks/gitlab/gc0123456789abcdef01234567',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

describe('forge (GitLab/Gitea) bindings', () => {
  it('validates repository paths per provider', () => {
    expect(isValidProviderRepository('github', 'owner/repo')).toBe(true)
    expect(isValidProviderRepository('github', 'group/sub/repo')).toBe(false)
    expect(isValidProviderRepository('gitlab', 'group/sub/project')).toBe(true)
    expect(isValidProviderRepository('gitlab', 'project')).toBe(false)
    expect(isValidProviderRepository('gitlab', 'group/../project')).toBe(false)
    expect(isValidProviderRepository('gitlab', 'group/project.git')).toBe(false)
    expect(isValidProviderRepository('gitea', 'team/site')).toBe(true)
    expect(isValidProviderRepository('gitea', 'team/nested/site')).toBe(false)
  })

  it('requires a connection and normalizes to the connection scope', () => {
    const draft = {
      provider: 'gitlab' as const,
      installationId: installation.installationId,
      connectionId: gitlabConnection.connectionId,
      repository: ' platform/web/site ',
      branch: 'main',
      rootDirectory: '.',
      watchPaths: '',
      installCommand: '',
      buildCommand: '',
    }
    expect(validateGitBindingDraft(draft)).toBeNull()
    const input = normalizeGitBindingDraft(draft)
    expect(input).toMatchObject({
      provider: 'gitlab',
      connectionId: gitlabConnection.connectionId,
      repository: 'platform/web/site',
    })
    expect(input).not.toHaveProperty('installationId')
    expect(validateGitBindingDraft({ ...draft, connectionId: '' })).toBe('connectionRequired')
  })

  it('offers a provider choice and a connection select when a forge connection exists', () => {
    const wrapper = mountManager({
      connections: [gitlabConnection],
      provider: 'gitlab',
      connectionId: gitlabConnection.connectionId,
      editing: true,
    })
    expect(wrapper.text()).toContain('GitLab deployments')
    expect(wrapper.text()).toContain('Provider')
    expect(wrapper.text()).toContain('Corp GitLab')
    expect(wrapper.find('input[placeholder="group/project"]').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('Browse repositories')
  })

  it('shows the form with only a forge connection and no GitHub installation', () => {
    const wrapper = mountManager({
      installations: [],
      installationId: '',
      connections: [gitlabConnection],
      provider: 'gitlab',
      connectionId: gitlabConnection.connectionId,
      editing: true,
    })
    expect(wrapper.find('form[aria-label="Repository binding"]').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('No installations')
  })

  it('renders a forge binding with its connection and base URL link', () => {
    const wrapper = mountManager({
      connections: [gitlabConnection],
      binding: {
        ...binding,
        provider: 'gitlab',
        installationId: null,
        connectionId: gitlabConnection.connectionId,
        repository: 'platform/web/site',
      },
    })
    expect(wrapper.text()).toContain('GitLab deployments')
    expect(wrapper.text()).toContain('Connection')
    expect(wrapper.text()).not.toContain('Installation')
    expect(wrapper.get('a[href="https://gitlab.example.test/platform/web/site"]').exists()).toBe(
      true
    )
  })

  it('allows pausing while the forge connection is suspended', () => {
    const wrapper = mountManager({
      connections: [{ ...gitlabConnection, status: 'SUSPENDED' }],
      binding: {
        ...binding,
        provider: 'gitlab',
        installationId: null,
        connectionId: gitlabConnection.connectionId,
      },
    })
    expect(wrapper.text()).toContain('Git connection is not active.')
    const disconnect = wrapper.findAll('button').find((b) => b.text() === 'Pause')!
    expect(disconnect.attributes('disabled')).toBeUndefined()
  })
})
