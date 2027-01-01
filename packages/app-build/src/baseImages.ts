import type { AppBaseImagePin } from './types.js'

/**
 * Runtime versions the detector accepts. Every one has an explicit entry in
 * `APP_BASE_IMAGE_DIGESTS`, so a detected version can always render a
 * reproducible base image reference.
 */
export const NODE_BASE_IMAGE_VERSIONS = ['16', '18', '20', '22', '24', '26'] as const
export const PYTHON_BASE_IMAGE_VERSIONS = ['3.9', '3.10', '3.11', '3.12', '3.13', '3.14'] as const
export const GO_BASE_IMAGE_VERSIONS = [
  '1.19',
  '1.20',
  '1.21',
  '1.22',
  '1.23',
  '1.24',
  '1.25',
] as const

/** The newest Active LTS line, used when a repository declares no version. */
export const NODE_BASE_IMAGE_DEFAULT_VERSION = '26'
export const PYTHON_BASE_IMAGE_DEFAULT_VERSION = '3.12'
export const GO_BASE_IMAGE_DEFAULT_VERSION = '1.22'

/**
 * Maintained base-image digest map for generated Dockerfiles. Keys are the
 * exact `repository:tag` reference without a registry host, matching the
 * images the templates use. Values are multi-architecture manifest-list
 * digests resolved from the registry; update the tag and digest together.
 */
export const APP_BASE_IMAGE_DIGESTS: Readonly<Record<string, string>> = Object.freeze({
  'node:16-bookworm-slim':
    'sha256:89061680359f5d9103d24f0066e2c96a8018c24d5c4fe8eb8d59d16dd4ab64ba',
  'node:18-bookworm-slim':
    'sha256:f9ab18e354e6855ae56ef2b290dd225c1e51a564f87584b9bd21dd651838830e',
  'node:20-bookworm-slim':
    'sha256:2cf067cfed83d5ea958367df9f966191a942351a2df77d6f0193e162b5febfc0',
  'node:22-bookworm-slim':
    'sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e',
  'node:24-bookworm-slim':
    'sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202',
  'node:26-bookworm-slim':
    'sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214',
  'python:3.9-slim': 'sha256:2d97f6910b16bd338d3060f261f53f144965f755599aab1acda1e13cf1731b1b',
  'python:3.10-slim': 'sha256:6ff506466f8b1e981719b468cc0023b8ef000b983cdec0eafe119d01f379e31d',
  'python:3.11-slim': 'sha256:460ebf263e489b10d56154d7e3f4380623a3dbbb28c1c71d49a0a9766864801d',
  'python:3.12-slim': 'sha256:df5f432ededef71dda688441d1e57f631b2427541ac6cce5cf65da41745d3f76',
  'python:3.13-slim': 'sha256:8ecf205d1da0963036b80808e1d91b2a92c6eb305ecf9e663b5b4934e33d0f1f',
  'python:3.14-slim': 'sha256:6d1ef73b35eb9aa9e2e268517bc82e2e8ec7a74dbac397b46c70b020331084d0',
  'golang:1.19-bookworm': 'sha256:da9da58d86d106a5dda2ce249b00cf3b31cdd626ea41597e476de7b4eebad8c4',
  'golang:1.20-bookworm': 'sha256:9fa9101141c01e9440216d32eb2b380b3c3079bea07aeab3546020cc91b3662c',
  'golang:1.21-bookworm': 'sha256:c6a5b9308b3f3095e8fde83c8bf4d68bd101fce606c1a0a1394522542509dda9',
  'golang:1.22-bookworm': 'sha256:3d699e4d15d0f8f13c9195c0632a16702b8cbdece2955af1c23b37ae5d55a253',
  'golang:1.23-bookworm': 'sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db',
  'golang:1.24-bookworm': 'sha256:1a6d4452c65dea36aac2e2d606b01b4a029ec90cc1ae53890540ce6173ea77ac',
  'golang:1.25-bookworm': 'sha256:3b4a11519ad929d1e1d261a12cff056f0c85b735253d7d861346b9c6f8b36437',
  'nginxinc/nginx-unprivileged:1.27-alpine':
    'sha256:65e3e85dbaed8ba248841d9d58a899b6197106c23cb0ff1a132b7bfe0547e4c0',
  'debian:bookworm-slim': 'sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c',
})

export function nodeBaseImageReference(version: string): string {
  return `node:${version}-bookworm-slim`
}

export function pythonBaseImageReference(version: string): string {
  return `python:${version}-slim`
}

export function goBaseImageReference(version: string): string {
  return `golang:${version}-bookworm`
}

export function nginxRuntimeBaseImageReference(): string {
  return 'nginxinc/nginx-unprivileged:1.27-alpine'
}

export function goRuntimeBaseImageReference(): string {
  return 'debian:bookworm-slim'
}

/**
 * Look up the pinned digest record for one rendered `image:tag`, or `null`
 * when the tag has no pin (a `runtimeVersion` override outside the
 * supported version lists).
 */
export function findBaseImagePin(image: string): AppBaseImagePin | null {
  const digest = APP_BASE_IMAGE_DIGESTS[image]
  return digest ? { image, digest } : null
}

/** Resolve one rendered `image:tag` to its pinned digest record. */
export function resolveBaseImagePin(image: string): AppBaseImagePin {
  const digest = APP_BASE_IMAGE_DIGESTS[image]
  if (!digest) {
    throw new Error(`no pinned digest is configured for base image ${JSON.stringify(image)}`)
  }
  return { image, digest }
}

/** `<image>:<tag>@<digest>` as written in a Dockerfile FROM line. */
export function pinnedBaseImageReference(pin: AppBaseImagePin): string {
  return `${pin.image}@${pin.digest}`
}
