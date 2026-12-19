export interface ContainerInstanceType {
  vcpuMicros: number
  memoryMib: number
  diskMb: number
}

export interface ContainerDeclaration {
  className: string
  schedulingPolicy: 'default' | 'durable_object'
  instance?: ContainerInstanceType
  maxInstances?: number
  imageName?: string
  imageCredentialRef?: string
  namedImages?: { name: string; image: string; credentialRef?: string }[]
}

export const CONTAINER_INSTANCE_TYPES = [
  { id: 'lite', instance: { vcpuMicros: 62_500, memoryMib: 256, diskMb: 2_000 } },
  { id: 'basic', instance: { vcpuMicros: 250_000, memoryMib: 1_024, diskMb: 4_000 } },
  { id: 'standard', instance: { vcpuMicros: 500_000, memoryMib: 4_096, diskMb: 8_000 } },
  { id: 'standard-2', instance: { vcpuMicros: 1_000_000, memoryMib: 6_144, diskMb: 12_000 } },
  { id: 'standard-3', instance: { vcpuMicros: 2_000_000, memoryMib: 8_192, diskMb: 16_000 } },
  { id: 'standard-4', instance: { vcpuMicros: 4_000_000, memoryMib: 12_288, diskMb: 20_000 } },
] as const

export function sameContainerInstance(
  a: ContainerInstanceType | null | undefined,
  b: ContainerInstanceType | null | undefined
): boolean {
  return (
    !!a &&
    !!b &&
    a.vcpuMicros === b.vcpuMicros &&
    a.memoryMib === b.memoryMib &&
    a.diskMb === b.diskMb
  )
}

/** `{vcpuMicros:1e6, memoryMib:4096, diskMb:8000}` → "1 vCPU · 4 GiB · 8 GB". */
export function containerInstanceLabel(i: ContainerInstanceType | null | undefined): string {
  if (!i) return 'default'
  const vcpu = +(i.vcpuMicros / 1_000_000).toFixed(4)
  const mem = i.memoryMib % 1024 === 0 ? `${i.memoryMib / 1024} GiB` : `${i.memoryMib} MiB`
  const disk = i.diskMb % 1000 === 0 ? `${i.diskMb / 1000} GB` : `${i.diskMb} MB`
  return `${vcpu} vCPU · ${mem} · ${disk}`
}

/** `registry/app@sha256:abcdef…` → name plus a short digest. */
export function splitContainerImage(ref: string): { name: string; digest: string } {
  const at = ref.lastIndexOf('@')
  if (at < 0) return { name: ref, digest: '' }
  return {
    name: ref.slice(0, at),
    digest: ref
      .slice(at + 1)
      .replace(/^sha256:/, '')
      .slice(0, 12),
  }
}

/** Containers tab of the worker that declares a class; `className` preselects it. */
export function workerContainersPath(
  worker: { teamId: string; name: string },
  className?: string
): string {
  const base = `/workers/${encodeURIComponent(worker.name)}/containers?team=${encodeURIComponent(worker.teamId)}`
  return className ? `${base}&class=${encodeURIComponent(className)}` : base
}

/** Container class names declared by the worker's active version, in
 *  declaration order. The plane lists and resolves declarations only on the
 *  active version, so an inactive candidate does not count. */
export function declaredContainerClasses(
  detail:
    | {
        worker: { activeVersionId?: string | null }
        versions: readonly { versionId: string; [field: string]: unknown }[]
      }
    | null
    | undefined
): string[] {
  const active = detail?.worker.activeVersionId
  if (!active) return []
  const declared = detail.versions.find((v) => v.versionId === active)?.containers
  if (!Array.isArray(declared)) return []
  const names = declared
    .map((item) =>
      item && typeof item === 'object' ? (item as { className?: unknown }).className : null
    )
    .filter((name): name is string => typeof name === 'string' && name.length > 0)
  return [...new Set(names)]
}
