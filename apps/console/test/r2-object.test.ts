import { describe, expect, it } from 'vitest'
import {
  decodeObject,
  encodeObject,
  maxR2ObjectBytes,
  publicR2ObjectUrl,
} from '../app/utils/r2Object'

describe('R2 object transfer', () => {
  it('preserves an empty file and all byte values across chunk boundaries', async () => {
    expect(decodeObject(await encodeObject(new Blob()))).toHaveLength(0)
    const input = Uint8Array.from({ length: 65539 }, (_, index) => index % 256)
    const result = decodeObject(await encodeObject(new Blob([input])))
    expect(Buffer.from(result).equals(Buffer.from(input))).toBe(true)
  })

  it('rejects files over the management channel limit', async () => {
    await expect(encodeObject(new Blob([new Uint8Array(maxR2ObjectBytes + 1)]))).rejects.toThrow(
      '4 MiB'
    )
  })

  it('builds public object URLs without losing key hierarchy or escaping delimiters', () => {
    expect(publicR2ObjectUrl('files.example.com', 'docs/hello world.txt')).toBe(
      'https://files.example.com/docs/hello%20world.txt'
    )
    expect(publicR2ObjectUrl('files.example.com', 'a/b?c#d/雪.txt')).toBe(
      'https://files.example.com/a/b%3Fc%23d/%E9%9B%AA.txt'
    )
  })
})
