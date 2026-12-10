import { normalizedLogText, stripAnsiSequences } from './logTail.mjs'

/** @typedef {Pick<import('./process.mjs').ProcessResult,'stdout'|'stderr'|'outputTruncated'>} StageOutput */
/** @typedef {(stage:string,output:StageOutput) => Promise<void>} RecordOutput */

/**
 * The plane's per-stage image-build log cap: at most this many bytes of
 * `stdout` plus `stderr` are accepted for one `(build, attempt, stage)`.
 * The plane imports this same constant to enforce its bound, so runner and
 * plane can never disagree. Runners must truncate to it before uploading,
 * or the plane rejects the capture at the end of a long build.
 */
export const IMAGE_BUILD_STAGE_LOG_BYTES = 2 * 1024 * 1024

/** The plane's per-stage worker git-deploy log cap (4 MiB, applied the same way). */
export const GIT_STAGE_LOG_BYTES = 4 * 1024 * 1024

/**
 * Marker appended to a capture that `stageCapture` cut to fit its byte
 * limit, so the stored log can never be mistaken for complete output. The
 * marker's bytes count toward the limit.
 */
export const STAGE_LOG_TRUNCATION_MARKER = '\n[truncated: output exceeded the stage-log limit]\n'

/** @param {string} value */
export function shellQuote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

// Derived fragments shorter than this are too likely to occur in ordinary
// output; the whole value is still masked at any length.
const MIN_FRAGMENT = 8
const BASE64_LINE = 76

/**
 * Partial forms a build can print a secret in without printing it whole:
 * the lines of a multiline value (util.inspect splits strings at newlines),
 * `echo "$S" | base64` (trailing newline, 76-column wrapping), and base64 of
 * a larger blob such as `Basic base64(user:secret)`.
 *
 * @param {string} value
 * @returns {string[]}
 */
function derivedSecretVariants(value) {
  /** @type {string[]} */
  const out = []
  const keep = (/** @type {string} */ fragment) => {
    if (fragment.length >= MIN_FRAGMENT) out.push(fragment)
  }
  const lines = value.split(/\r?\n/)
  if (lines.length > 1) {
    for (const line of lines) {
      keep(line)
      keep(JSON.stringify(line).slice(1, -1))
    }
  }
  const bytes = Buffer.from(value)
  for (const whole of [bytes, Buffer.from(value + '\n')]) {
    const encoded = whole.toString('base64')
    out.push(encoded)
    for (let at = 0; at < encoded.length; at += BASE64_LINE) {
      keep(encoded.slice(at, at + BASE64_LINE))
    }
  }
  // Inside a larger encoded blob the value starts at offset 0, 1 or 2 mod 3.
  // Base64 char i covers bits [6i, 6i+6), so only the chars whose bits all
  // fall inside the value are stable whatever bytes surround it.
  for (const offset of [0, 1, 2]) {
    const length = offset + bytes.length
    const encoded = Buffer.concat([new Uint8Array(offset), bytes]).toString('base64')
    keep(encoded.slice(Math.ceil((8 * offset) / 6), Math.floor((8 * length) / 6)))
  }
  return out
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
      ...derivedSecretVariants(value),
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
 * `maxBytes` bounds `stdout` plus `stderr` together. The default is the
 * strictest plane stage-log cap, so a capture built without an explicit
 * limit is accepted by every plane log endpoint. When the limit cuts the
 * capture, the truncation marker is appended inside the same budget and
 * `truncated` is set.
 * @param {StageOutput} output
 * @param {import('./job.mjs').BuildVariable[]} env
 * @param {import('./redaction.mjs').Redactor} redactor
 * @param {number} [maxBytes]
 */
export function stageCapture(output, env, redactor, maxBytes = IMAGE_BUILD_STAGE_LOG_BYTES) {
  // A partial process capture can end inside a credential.
  if (output.outputTruncated) return { stdout: '', stderr: '', truncated: true }
  const normalize = (/** @type {string} */ value) =>
    normalizedLogText(redactor.redact(stripAnsiSequences(value)))
  const masked = maskBuildOutput(
    { ...output, stdout: normalize(output.stdout), stderr: normalize(output.stderr) },
    env
  )
  const limit =
    Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : IMAGE_BUILD_STAGE_LOG_BYTES
  const stdoutText = redactor.redact(masked.stdout)
  const stderrText = redactor.redact(masked.stderr)
  const totalBytes = Buffer.byteLength(stdoutText) + Buffer.byteLength(stderrText)
  const truncated = totalBytes > limit
  const markerBytes = Buffer.byteLength(STAGE_LOG_TRUNCATION_MARKER)
  const marker = truncated && markerBytes < limit ? STAGE_LOG_TRUNCATION_MARKER : ''
  let remaining = limit - Buffer.byteLength(marker)
  /** @param {string} text */
  const clean = (text) => {
    const bytes = Buffer.from(text)
    let end = Math.min(remaining, bytes.length)
    if (end < bytes.length) {
      while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--
    }
    remaining -= end
    return end === bytes.length ? text : Buffer.from(bytes.subarray(0, end)).toString('utf8')
  }
  let stdout = clean(stdoutText)
  let stderr = clean(stderrText)
  if (marker) {
    // The marker belongs to the stream the limit actually cut: stdout when
    // it consumed the budget, otherwise stderr.
    if (Buffer.byteLength(stdout) < Buffer.byteLength(stdoutText)) stdout += marker
    else stderr += marker
  }
  return { stdout, stderr, truncated }
}
