export const maxR2ObjectBytes = 4 * 1024 * 1024

export async function encodeObject(file: Blob): Promise<string> {
  if (file.size > maxR2ObjectBytes) throw new Error('Maximum object size is 4 MiB')
  const bytes = new Uint8Array(await file.arrayBuffer())
  const parts: string[] = []
  for (let i = 0; i < bytes.length; i += 32768) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 32768)))
  }
  return btoa(parts.join(''))
}

export function decodeObject(base64: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
}

/** Public object URL served by the bucket's system Worker. Encode each key
 * segment so spaces, Unicode and delimiters survive while `/` keeps its key
 * hierarchy meaning. */
export function publicR2ObjectUrl(hostname: string, key: string): string {
  const path = key.split('/').map(encodeURIComponent).join('/')
  return `https://${hostname}/${path}`
}
