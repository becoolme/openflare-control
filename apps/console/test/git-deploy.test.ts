import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { defineComponent, h } from 'vue'
import GitDeploymentSummary from '~/components/GitDeploymentSummary.vue'
import WorkerGitDeploy from '~/components/WorkerGitDeploy.vue'
import Badge from '~/components/ui/Badge.vue'
import Button from '~/components/ui/Button.vue'
import type {
  GitDeploymentJobInfo,
  GitInstallationInfo,
  GitRepositoryBindingInfo,
} from '~/composables/useConsoleApi'
import {
  gitDeploymentError,
  gitDeploymentTone,
  isValidGitBranchName,
  isValidGitRepository,
  isValidGitRootDirectory,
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
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  bindings: 1,
}

const binding: GitRepositoryBindingInfo = {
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
    NuxtLink,
    UiBadge: Badge,
    UiButton: Button,
    GitDeploymentSummary,
  },
}

function mountManager(props: Record<string, unknown> = {}) {
  return mount(WorkerGitDeploy, {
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
      installCommand: ' ',
      buildCommand: 'pnpm build',
    }
    expect(validateGitBindingDraft(draft)).toBeNull()
    expect(normalizeGitBindingDraft(draft)).toEqual({
      installationId: installation.installationId,
      repository: 'openflare-test/demo',
      branch: 'main',
      rootDirectory: '.',
      installCommand: null,
      buildCommand: 'pnpm build',
    })
    expect(validateGitBindingDraft({ ...draft, installationId: '' })).toBe('Installation required.')
    expect(validateGitBindingDraft({ ...draft, repository: 'bad' })).toBe('Invalid repository.')
  })

  it('maps deployment status, commit and error for compact display', () => {
    expect(gitDeploymentTone('SUCCEEDED')).toBe('ok')
    expect(gitDeploymentTone('FAILED')).toBe('err')
    expect(gitDeploymentTone('QUEUED')).toBe('warn')
    expect(gitDeploymentTone('BUILDING')).toBe('info')
    expect(shortCommitSha(job.commitSha)).toBe('0123456')
    expect(gitDeploymentError(job)).toBe('BUILD_FAILED: pnpm build exited 1')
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
})

describe('WorkerGitDeploy', () => {
  it('shows the connect form for an unbound worker and emits save', async () => {
    const wrapper = mountManager()
    expect(wrapper.text()).toContain('GitHub deployments')
    expect(wrapper.text()).not.toContain('Latest deployment')
    expect(wrapper.find('select').exists()).toBe(true)
    await wrapper.get('input[placeholder="owner/repo"]').setValue('openflare-test/demo')
    expect(wrapper.emitted('update:repository')).toEqual([['openflare-test/demo']])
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
    expect(wrapper.find('form').exists()).toBe(false)
    expect(wrapper.get('a[href="https://github.com/openflare-test/demo"]').exists()).toBe(true)
  })

  it('emits edit and disconnect for an active binding', async () => {
    const wrapper = mountManager({ binding })
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Edit')!
      .trigger('click')
    expect(wrapper.emitted('edit')).toHaveLength(1)
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Disconnect')!
      .trigger('click')
    expect(wrapper.emitted('disconnect')).toHaveLength(1)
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
  })
})
