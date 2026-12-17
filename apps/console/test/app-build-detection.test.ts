import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import AppBuildDetection from '~/components/AppBuildDetection.vue'
import UiBadge from '~/components/ui/Badge.vue'
import type {
  ContainerUploadDetectionPreview,
  GitDetectionPreview,
} from '~/types/generated/plane-openapi.v1'

const DETECTION = {
  framework: 'next' as const,
  confidence: 'high' as const,
  evidence: ['package.json depends on next@^15', 'pnpm-lock.yaml present'],
  packageManager: 'pnpm' as const,
  packageManagerVersion: null,
  runtimeVersion: '22',
  install: 'pnpm install --frozen-lockfile',
  build: 'pnpm run build',
  start: 'pnpm start',
  outputDir: '.next',
  port: 3000,
  templateId: 'next@1',
  outputMode: 'standalone' as const,
  lockfile: 'pnpm-lock.yaml',
  manifestFiles: ['package.json', 'pnpm-lock.yaml'],
  hasPublicDir: false,
}

function generatedPreview(
  over: Partial<ContainerUploadDetectionPreview> = {}
): ContainerUploadDetectionPreview {
  return {
    plan: {
      ok: true,
      plan: {
        strategy: 'generated',
        strategyVersion: 'generated-v1',
        dockerfilePath: 'Dockerfile',
        dockerfile: 'FROM node:22-alpine\nCMD ["node", "server.js"]\n',
        dockerignore: 'node_modules\n',
        dockerignorePath: '.dockerignore',
        templateId: 'next@1',
        detection: DETECTION,
        evidence: DETECTION.evidence,
        port: 3000,
        baseImages: [
          {
            image: 'node:22-bookworm-slim',
            digest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          },
        ],
      },
    },
    dockerfilePresent: false,
    portHint: 3000,
    portHintSource: 'detection',
    ...over,
  }
}

function dockerfilePreview(): GitDetectionPreview {
  return {
    plan: {
      ok: true,
      plan: {
        strategy: 'dockerfile',
        strategyVersion: 'dockerfile-v1',
        dockerfilePath: 'Dockerfile',
        dockerfile: null,
        dockerignore: null,
        dockerignorePath: '.dockerignore',
        templateId: null,
        detection: null,
        evidence: ['Dockerfile found at ./Dockerfile'],
        port: null,
        baseImages: [],
      },
    },
    dockerfilePresent: true,
    portHint: null,
    portHintSource: null,
    commitSha: 'b'.repeat(40),
  }
}

function noMatchPreview(): ContainerUploadDetectionPreview {
  return {
    plan: {
      ok: false,
      error: {
        code: 'NO_FRAMEWORK_DETECTED',
        message:
          'No Dockerfile exists at ./Dockerfile and no supported framework was detected. Add a Dockerfile, choose a framework in the app build settings, or add one of the checked manifests.',
        checked: [
          'Dockerfile at the configured path',
          'package.json framework dependencies',
          'requirements.txt / pyproject.toml',
          'go.mod',
        ],
      },
    },
    dockerfilePresent: false,
    portHint: null,
    portHintSource: null,
  }
}

function mountPanel(
  props: Record<string, unknown>,
  components: Record<string, unknown> = { UiBadge }
) {
  return mount(AppBuildDetection, {
    props,
    global: { components },
  })
}

describe('AppBuildDetection', () => {
  it('reports a found Dockerfile and its evidence', () => {
    const wrapper = mountPanel({ preview: dockerfilePreview() })
    expect(wrapper.get('[data-detection-state]').attributes('data-detection-state')).toBe(
      'dockerfile'
    )
    expect(wrapper.text()).toContain('Dockerfile found')
    expect(wrapper.get('[data-dockerfile-path]').text()).toBe('Dockerfile')
    expect(wrapper.get('[data-detection-evidence]').text()).toContain(
      'Dockerfile found at ./Dockerfile'
    )
    expect(wrapper.find('[data-override-start]').exists()).toBe(false)
    expect(wrapper.find('[data-dockerfile-preview]').exists()).toBe(false)
  })

  it('shows the detected framework, confidence and collapsible generated Dockerfile', () => {
    const wrapper = mountPanel({ preview: generatedPreview() })
    expect(wrapper.get('[data-detection-state]').attributes('data-detection-state')).toBe(
      'generated'
    )
    expect(wrapper.get('[data-detected-framework]').text()).toBe('Next.js')
    expect(wrapper.get('[data-detection-confidence]').text()).toBe('high confidence')
    expect(wrapper.get('[data-template-id]').text()).toBe('next@1')
    const evidence = wrapper.get('[data-detection-evidence]').text()
    expect(evidence).toContain('package.json depends on next@^15')
    expect(evidence).toContain('pnpm-lock.yaml present')

    const details = wrapper.get('[data-dockerfile-preview]')
    expect((details.element as HTMLDetailsElement).open).toBe(false)
    expect(details.get('[data-dockerfile-body]').text()).toContain('FROM node:22-alpine')
    expect(details.get('summary').text()).toBe('Generated Dockerfile')
  })

  it('lists every input the detector checked when nothing matched', () => {
    const wrapper = mountPanel({ preview: noMatchPreview() })
    expect(wrapper.get('[data-detection-state]').attributes('data-detection-state')).toBe('none')
    expect(wrapper.get('[data-detection-code]').text()).toBe('NO_FRAMEWORK_DETECTED')
    expect(wrapper.get('[data-detection-message]').text()).toContain('no supported framework')
    const checked = wrapper.get('[data-detection-checked]').text()
    expect(checked).toContain('Dockerfile at the configured path')
    expect(checked).toContain('package.json framework dependencies')
    expect(checked).toContain('requirements.txt / pyproject.toml')
    expect(checked).toContain('go.mod')
    expect(wrapper.find('[data-override-start]').exists()).toBe(false)
    expect(wrapper.find('[data-dockerfile-preview]').exists()).toBe(false)
  })

  it('prefills the detected command and port and emits edited overrides', async () => {
    const wrapper = mountPanel({ preview: generatedPreview(), overrides: {} })
    const start = wrapper.get('[data-override-start]')
    const port = wrapper.get('[data-override-port]')
    expect((start.element as HTMLInputElement).placeholder).toBe('pnpm start')
    expect((port.element as HTMLInputElement).placeholder).toBe('3000')
    expect(wrapper.get('[data-detection-effective]').text()).toContain('pnpm start')
    expect(wrapper.get('[data-detection-effective]').text()).toContain('port 3000')

    await start.setValue('node custom-server.mjs')
    expect(wrapper.emitted('update:overrides')?.at(-1)).toEqual([
      { start: 'node custom-server.mjs' },
    ])

    await wrapper.setProps({ overrides: { start: 'node custom-server.mjs' } })
    expect(wrapper.get('[data-detection-effective]').text()).toContain('node custom-server.mjs')

    await port.setValue('8080')
    expect(wrapper.emitted('update:overrides')?.at(-1)).toEqual([
      { start: 'node custom-server.mjs', port: 8080 },
    ])
    await wrapper.setProps({ overrides: { start: 'node custom-server.mjs', port: 8080 } })
    expect(wrapper.get('[data-detection-effective]').text()).toContain('port 8080')
  })

  it('keeps other overrides, drops a cleared command and explains an invalid port', async () => {
    const wrapper = mountPanel({
      preview: generatedPreview(),
      overrides: { start: 'node old.js', build: 'pnpm run custom-build' },
    })
    await wrapper.get('[data-override-start]').setValue('')
    expect(wrapper.emitted('update:overrides')?.at(-1)).toEqual([
      { build: 'pnpm run custom-build' },
    ])

    const port = wrapper.get('[data-override-port]')
    await port.setValue('70000')
    expect(wrapper.emitted('update:overrides')).toHaveLength(1)
    expect((port.element as HTMLInputElement).value).toBe('70000')
    expect(port.attributes('aria-invalid')).toBe('true')
    expect(wrapper.get('[role="alert"]').text()).toContain('between 1 and 65535')
  })

  it('hides the override editor from read-only viewers', () => {
    const wrapper = mountPanel({ preview: generatedPreview(), editable: false })
    expect(wrapper.find('[data-override-start]').exists()).toBe(false)
    expect(wrapper.get('[data-detection-effective]').text()).toContain('pnpm start')
  })

  it('announces that detection is running', () => {
    const wrapper = mountPanel({ pending: true })
    expect(wrapper.get('[data-detection-state]').attributes('data-detection-state')).toBe('pending')
    expect(wrapper.text()).toContain('Checking the build context')
  })
})
