// Minimal dotenv line editing. The updater only ever touches
// OPENFLARE_IMAGE_TAG; secrets and comments are preserved byte-for-byte
// outside that one logical line.

export function readEnvValue(text, key) {
  const re = new RegExp(`^${key}=(.*)$`, 'm')
  const match = re.exec(text)
  if (!match) return null
  return match[1].trim()
}

export function upsertEnvValue(text, key, value) {
  const line = `${key}=${value}`
  const re = new RegExp(`^#?[ \\t]*${key}=.*$`, 'm')
  if (re.test(text)) {
    const out = text.replace(re, line)
    return out.endsWith('\n') ? out : `${out}\n`
  }
  const prefix = text.length === 0 ? '' : text.endsWith('\n') ? text : `${text}\n`
  return `${prefix}${line}\n`
}
