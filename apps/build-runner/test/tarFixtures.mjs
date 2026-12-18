import { gzipSync } from 'node:zlib'

const TAR_BLOCK = 512

/** @param {Buffer} target @param {string} value @param {number} offset @param {number} length */
function writeString(target, value, offset, length) {
  const bytes = Buffer.from(value, 'utf8')
  bytes.copy(target, offset, 0, Math.min(bytes.byteLength, length))
}

/** @param {Buffer} target @param {number} value @param {number} offset @param {number} length */
function writeOctal(target, value, offset, length) {
  writeString(
    target,
    Math.trunc(value)
      .toString(8)
      .padStart(length - 1, '0'),
    offset,
    length - 1
  )
}

/**
 * @param {{ name: string, type?: string, size?: number, mode?: number, linkname?: string }} entry
 * @returns {Buffer}
 */
function header(entry) {
  const block = Buffer.alloc(TAR_BLOCK)
  writeString(block, entry.name, 0, 100)
  writeOctal(block, entry.mode ?? 0o644, 100, 8)
  writeOctal(block, 0, 108, 8)
  writeOctal(block, 0, 116, 8)
  writeOctal(block, entry.size ?? 0, 124, 12)
  writeOctal(block, 0, 136, 12)
  for (let index = 148; index < 156; index += 1) block[index] = 0x20
  block[156] = (entry.type ?? '0').charCodeAt(0)
  writeString(block, entry.linkname ?? '', 157, 100)
  writeString(block, 'ustar', 257, 5)
  writeString(block, '00', 263, 2)
  let checksum = 0
  for (const byte of block) checksum += byte
  writeString(block, `${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8)
  return block
}

/** @param {number} size */
function padding(size) {
  return (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK
}

/**
 * @param {{ name: string, type?: string, mode?: number, linkname?: string }} entry
 * @param {Buffer} [data]
 * @returns {Buffer}
 */
export function tarEntry(entry, data = Buffer.alloc(0)) {
  return Buffer.concat([
    header({ ...entry, size: data.byteLength }),
    data,
    Buffer.alloc(padding(data.byteLength)),
  ])
}

/** @param {string} key @param {string} value @returns {Buffer} */
export function paxRecord(key, value) {
  const body = Buffer.from(`${key}=${value}\n`, 'utf8')
  let digits = 1
  for (;;) {
    const length = digits + 1 + body.byteLength
    const next = String(length).length
    if (next === digits) return Buffer.concat([Buffer.from(`${length} `, 'ascii'), body])
    digits = next
  }
}

/** @param {Buffer[]} entries @returns {Buffer} */
export function tar(entries) {
  return Buffer.concat([...entries, Buffer.alloc(TAR_BLOCK * 2)])
}

/** @param {Buffer} archive @returns {Buffer} */
export function gzipContext(archive) {
  return gzipSync(archive)
}
