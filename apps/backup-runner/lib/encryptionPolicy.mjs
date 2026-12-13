/**
 * Encryption-at-rest policy for backup artifacts.
 *
 * Every artifact carries `state/.env` with PLANE_SECRETS_KEY — the master key
 * that opens every stored ciphertext — beside the signing secret and the
 * database dump. Writing that plaintext onto a backup volume or into an S3
 * bucket hands full control-plane secret disclosure to anyone who can read
 * the storage: a co-mounted container, a local host user, the provider, or a
 * misconfigured bucket. Encryption is therefore not opt-in: the runner
 * refuses to operate without at least one age recipient unless the operator
 * explicitly acknowledges plaintext artifacts with BACKUP_ALLOW_PLAINTEXT=1.
 * An override that is set but worthless (recipients configured anyway) is
 * fine — recipients always win.
 */

/**
 * Decide the encryption posture at startup. Returns null when the runner may
 * proceed, or the refusal message when it must exit. Exported for the tests.
 */
export function encryptionRefusal({ recipients, allowPlaintext }) {
  if (recipients.length > 0) return null
  if (allowPlaintext === true) return null
  return (
    'backup artifacts are not encrypted and BACKUP_ALLOW_PLAINTEXT is not set. ' +
    'Artifacts carry PLANE_SECRETS_KEY — the master key opening every stored credential. ' +
    'Configure OPENFLARE_BACKUP_AGE_RECIPIENTS with at least one age public key ' +
    '(the identity stays offline; scripts/restore.sh needs it only for a restore), ' +
    'or explicitly accept plaintext artifacts with OPENFLARE_BACKUP_ALLOW_PLAINTEXT=1'
  )
}

/**
 * Parse the plaintext acknowledgement. Only the exact string `1` counts: an
 * operator fat-fingering `yes` or `true` must not silently opt into plaintext
 * master-key artifacts — the refusal message tells them the exact spelling.
 */
export function parseAllowPlaintext(raw) {
  return String(raw ?? '') === '1'
}
