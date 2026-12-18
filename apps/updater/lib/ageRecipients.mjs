// age recipients for the pre-upgrade Postgres dump. The updater reads the
// same OPENFLARE_BACKUP_AGE_RECIPIENTS the installer writes for the
// backup-runner, so one operator decision ("my backups are sealed to these
// public keys") covers both backup paths. The parser mirrors
// apps/backup-runner/lib/config.mjs#parseAgeRecipients; the two apps ship as
// separate images with no shared runtime package, so it is duplicated on
// purpose and pinned by tests on both sides.

export const AGE_RECIPIENTS_ENV = 'OPENFLARE_BACKUP_AGE_RECIPIENTS'

// Native X25519 (`age1…`, bech32 lowercase) or an SSH public key age accepts
// directly. Plugin recipients (`age1yubikey1…`) match the first shape.
const AGE_RECIPIENT = /^(?:age1[0-9a-z]{58,}|ssh-(?:ed25519|rsa) [A-Za-z0-9+/]+={0,2})$/

/**
 * Parse an age recipient list: newline or comma separated, blank lines and
 * `#` comments ignored, an SSH key's trailing comment stripped, duplicates
 * dropped. An identity (`AGE-SECRET-KEY-…`) is refused without echoing any of
 * it — identities stay offline by design.
 */
export function parseAgeRecipients(raw) {
  const out = []
  for (const piece of String(raw ?? '').split(/[\n,]/)) {
    const line = piece.trim()
    if (!line || line.startsWith('#')) continue
    const recipient = line.startsWith('ssh-') ? line.split(/\s+/).slice(0, 2).join(' ') : line
    if (/^AGE-SECRET-KEY-/i.test(recipient)) {
      throw new Error(
        `${AGE_RECIPIENTS_ENV}: holds an age identity (AGE-SECRET-KEY-…); configure the public recipient only and keep the identity offline`
      )
    }
    if (!AGE_RECIPIENT.test(recipient)) {
      throw new Error(
        `${AGE_RECIPIENTS_ENV}: not an age recipient: ${recipient.slice(0, 24)}… (expected age1… or ssh-ed25519/ssh-rsa public key)`
      )
    }
    if (!out.includes(recipient)) out.push(recipient)
  }
  return out
}
