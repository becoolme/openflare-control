export interface ContainerInstanceType {
  vcpuMicros: number
  memoryMib: number
  diskMb: number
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

export function containerPath(c: { className: string; workerId: string }): string {
  return `/containers/${encodeURIComponent(c.className)}?workerId=${encodeURIComponent(c.workerId)}`
}
