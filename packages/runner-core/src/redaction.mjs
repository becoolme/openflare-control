/**
 * Normalize a candidate secret; shorter values are ignored to avoid degenerate
 * replacement of normal log text.
 *
 * @param {unknown} secret
 * @returns {string | null}
 */
function normalizeSecret(secret) {
  if (typeof secret !== 'string') return null
  const value = secret.trim()
  return value.length >= 8 ? value : null
}

/**
 * Best-effort secret scrubbing for every runner log/error path. Dynamic
 * secrets are registered as soon as they are minted/read; the static patterns
 * cover common GitHub token forms, JWTs, and credential-bearing HTTPS remotes.
 *
 * Static secrets are registered through `addStatic` and survive
 * `remove`, which exists for per-job and per-delivery credentials: installation
 * tokens are minted for each use, and the long-lived redactor must not
 * accumulate them for the life of the process.
 */
export class Redactor {
  /** @param {readonly string[]} [secrets] */
  constructor(secrets = []) {
    /** @type {Set<string>} */
    this.secrets = new Set()
    /** @type {Set<string>} */
    this.staticSecrets = new Set()
    for (const secret of secrets) this.addStatic(secret)
  }

  /**
   * Register an in-memory secret. Values shorter than eight characters are
   * ignored.
   *
   * @param {unknown} secret secret value
   */
  add(secret) {
    const value = normalizeSecret(secret)
    if (value !== null) this.secrets.add(value)
  }

  /**
   * Register a secret that must never be removed by `remove`, such as the
   * runner bearer token or the GitHub App private key.
   *
   * @param {unknown} secret secret value
   */
  addStatic(secret) {
    const value = normalizeSecret(secret)
    if (value === null) return
    this.secrets.add(value)
    this.staticSecrets.add(value)
  }

  /**
   * Drop a dynamically registered secret so per-job credentials do not
   * accumulate. Values registered through `addStatic` are ignored.
   *
   * @param {unknown} secret secret value
   */
  remove(secret) {
    const value = normalizeSecret(secret)
    if (value === null || this.staticSecrets.has(value)) return
    this.secrets.delete(value)
  }

  /**
   * @param {unknown} input arbitrary text
   * @returns {string} redacted text
   */
  redact(input) {
    let output = String(input ?? '')
    const secrets = [...this.secrets].sort((a, b) => b.length - a.length)
    for (const secret of secrets) {
      if (secret) output = output.split(secret).join('[redacted]')
      const encoded = encodeURIComponent(secret)
      if (encoded !== secret) output = output.split(encoded).join('[redacted]')
      const jsonEscaped = JSON.stringify(secret).slice(1, -1)
      if (jsonEscaped !== secret) output = output.split(jsonEscaped).join('[redacted]')
    }

    output = output.replace(
      /https:\/\/x-access-token:[^@\s]+@/gi,
      'https://x-access-token:[redacted]@'
    )
    output = output.replace(/github_pat_[A-Za-z0-9_]{20,}/g, '[redacted-github-token]')
    output = output.replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[redacted-github-token]')
    output = output.replace(
      /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
      '[redacted-jwt]'
    )
    output = output.replace(/\b(authorization\s*:\s*bearer\s+)[^\s,;]+/gi, '$1[redacted]')
    output = output.replace(/\b(bearer\s+)[^\s,;]+/gi, '$1[redacted]')
    return output
  }

  /**
   * True when text contains a registered exact secret. Used by boundary tests
   * and defensive checks; never exposes the secret itself.
   *
   * @param {unknown} input arbitrary text
   * @returns {boolean}
   */
  containsRegisteredSecret(input) {
    const text = String(input ?? '')
    for (const secret of this.secrets) {
      if (!secret) continue
      if (text.includes(secret)) return true
      const encoded = encodeURIComponent(secret)
      if (encoded !== secret && text.includes(encoded)) return true
      const jsonEscaped = JSON.stringify(secret).slice(1, -1)
      if (jsonEscaped !== secret && text.includes(jsonEscaped)) return true
    }
    return false
  }
}

/**
 * @param {readonly string[]} secrets exact secrets
 * @param {unknown} input arbitrary text
 * @returns {string}
 */
export function redactText(input, secrets = []) {
  return new Redactor(secrets).redact(input)
}
