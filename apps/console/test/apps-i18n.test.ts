import { mount } from '@vue/test-utils'
import { ref } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AppBuildDetection from '~/components/AppBuildDetection.vue'
import AppUploadDropZone from '~/components/AppUploadDropZone.vue'
import GitConnections from '~/components/GitConnections.vue'
import Badge from '~/components/ui/Badge.vue'
import Button from '~/components/ui/Button.vue'
import Select from '~/components/ui/Select.vue'
import Skeleton from '~/components/ui/Skeleton.vue'
import { translate, useI18n } from '~/composables/useI18n'
import type { ContainerUploadDetectionPreview } from '~/types/generated/plane-openapi.v1'

afterEach(() => {
  useI18n().setLocale('en')
  vi.unstubAllGlobals()
})

const connection = {
  connectionId: 'gc0123456789abcdef01234567',
  provider: 'gitlab' as const,
  displayName: 'Corp GitLab',
  baseUrl: 'https://gitlab.example.test',
  tokenUsername: null,
  hasAccessToken: true,
  status: 'ACTIVE' as const,
  webhookPath: '/webhooks/gitlab/gc0123456789abcdef01234567',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  bindings: 1,
}

function mountConnections(props: Record<string, unknown> = {}) {
  return mount(GitConnections, {
    props: {
      connections: [connection],
      loading: false,
      error: null,
      pending: false,
      dialogOpen: false,
      editing: false,
      formError: null,
      fieldErrors: {},
      webhookSecret: null,
      webhookSecretPath: null,
      provider: 'gitlab',
      displayName: '',
      baseUrl: '',
      tokenUsername: '',
      accessToken: '',
      status: 'ACTIVE',
      rotateWebhookSecret: false,
      ...props,
    },
    global: {
      components: { UiBadge: Badge, UiButton: Button, UiSelect: Select, UiSkeleton: Skeleton },
      stubs: { teleport: true },
    },
  })
}

const generatedPreview = {
  plan: {
    ok: true,
    plan: {
      strategy: 'generated',
      strategyVersion: 'generated-v1',
      dockerfilePath: 'Dockerfile',
      dockerfile: 'FROM node:22-alpine\n',
      dockerignore: null,
      dockerignorePath: '.dockerignore',
      templateId: 'next@1',
      detection: {
        framework: 'next',
        confidence: 'high',
        evidence: ['package.json depends on next'],
        packageManager: 'pnpm',
        packageManagerVersion: null,
        runtimeVersion: '22',
        install: 'pnpm install',
        build: 'pnpm run build',
        start: 'pnpm start',
        outputDir: '.next',
        port: 3000,
        templateId: 'next@1',
        outputMode: 'standalone',
        lockfile: 'pnpm-lock.yaml',
        manifestFiles: ['package.json'],
        hasPublicDir: false,
      },
      evidence: ['package.json depends on next'],
      port: 3000,
      baseImages: [],
    },
  },
  dockerfilePresent: false,
  portHint: 3000,
  portHintSource: 'detection',
} as unknown as ContainerUploadDetectionPreview

describe('apps localization', () => {
  it('renders git connections copy in Simplified Chinese', () => {
    useI18n().setLocale('zh-CN')
    const wrapper = mountConnections({
      webhookSecret: 'generated-secret',
      webhookSecretPath: connection.webhookPath,
    })
    const text = wrapper.text()
    expect(text).toContain(translate('zh-CN', 'gitConnections.title'))
    expect(text).toContain(translate('zh-CN', 'gitConnections.add'))
    expect(text).toContain(translate('zh-CN', 'gitConnections.providerDefault'))
    expect(text).toContain(connection.webhookPath)
    expect(text).not.toContain('Add connection')
    expect(text).not.toContain('shown exactly once')
  })

  it('renders the upload drop zone in Traditional Chinese', () => {
    useI18n().setLocale('zh-TW')
    vi.stubGlobal('ref', ref)
    const wrapper = mount(AppUploadDropZone, {
      global: { components: { UiButton: Button } },
    })
    const text = wrapper.text()
    expect(text).toContain(translate('zh-TW', 'appUploadDropZone.title'))
    expect(text).toContain(translate('zh-TW', 'appUploadDropZone.chooseFolder'))
    expect(text).not.toContain('Choose folder')
  })

  it('renders build detection labels in Simplified Chinese', () => {
    useI18n().setLocale('zh-CN')
    const wrapper = mount(AppBuildDetection, {
      props: { preview: generatedPreview },
      global: { components: { UiBadge: Badge } },
    })
    const text = wrapper.text()
    expect(text).toContain(translate('zh-CN', 'appBuildDetection.generated'))
    expect(text).toContain(translate('zh-CN', 'appBuildDetection.evidence'))
    expect(text).toContain(
      translate('zh-CN', 'appBuildDetection.confidence', {
        level: translate('zh-CN', 'appBuildDetection.confidenceHigh'),
      })
    )
    expect(text).not.toContain('Evidence')
  })
})
