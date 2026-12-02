import { normalizedLogText, stripAnsiSequences } from './logTail.mjs'

/** @typedef {Pick<import('./process.mjs').ProcessResult,'stdout'|'stderr'|'outputTruncated'>} StageOutput */
/** @typedef {(stage:string,output:StageOutput) => Promise<void>} RecordOutput */

/** @param {string} value */
export function shellQuote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** @template {StageOutput} T @param {T} result @param {import('./job.mjs').BuildVariable[]} env */
export function maskBuildOutput(result, env) {
  // A bounded capture can end inside a secret. Preserve the truncation flag
  // without publishing either incomplete stream.
  if (result.outputTruncated) return { ...result, stdout: '', stderr: '' }
  const variants = new Set()
  for (const { secret, value } of env) {
    if (!secret || !value) continue
    for (const variant of [
      value,
      shellQuote(value),
      encodeURIComponent(value),
      JSON.stringify(value).slice(1, -1),
      Buffer.from(value).toString('base64'),
    ]) {
      const stripped = stripAnsiSequences(variant)
      if (stripped) variants.add(stripped)
      const normalized = normalizedLogText(variant)
      if (normalized) variants.add(normalized)
    }
  }
  if (!variants.size) return result
  // Replace all names in one pass so short secrets cannot match the replacement itself.
  const pattern = [...variants]
    .sort((a, b) => b.length - a.length)
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')
  const matches = new RegExp(pattern, 'g')
  const mask = (/** @type {string} */ text) =>
    stripAnsiSequences(text).replace(matches, '[redacted]')
  return { ...result, stdout: mask(result.stdout), stderr: mask(result.stderr) }
}

/** Redact the whole capture before enforcing the storage byte limit.
 * @param {StageOutput} output
 * @param {import('./job.mjs').BuildVariable[]} env
 * @param {import('./redaction.mjs').Redactor} redactor
 */
export function stageCapture(output, env, redactor) {
  // A partial process capture can end inside a credential.
  if (output.outputTruncated) return { stdout: '', stderr: '', truncated: true }
  const normalize = (/** @type {string} */ value) =>
    normalizedLogText(redactor.redact(stripAnsiSequences(value)))
  const masked = maskBuildOutput(
    { ...output, stdout: normalize(output.stdout), stderr: normalize(output.stderr) },
    env
  )
  let remaining = 4 * 1024 * 1024
  let truncated = false
  const clean = (/** @type {string} */ value) => {
    const text = redactor.redact(value)
    const bytes = Buffer.from(text)
    let end = Math.min(remaining, bytes.length)
    if (end < bytes.length) {
      truncated = true
      while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--
    }
    remaining -= end
    return end === bytes.length ? text : Buffer.from(bytes.subarray(0, end)).toString('utf8')
  }
  return { stdout: clean(masked.stdout), stderr: clean(masked.stderr), truncated }
}
