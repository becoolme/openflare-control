import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import type { SecretEncryptionContext, SecretsCipher } from './secretsCipher.js'

export const buildVariableName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)
  .refine(
    (n) =>
      !/^(?:CI|HOME|PATH|IFS|ENV|BASH_ENV|SHELLOPTS|BASHOPTS|PS4|OPENFLARE_.*|PLANE_.*|GIT_RUNNER_.*|DOCKER_.*)$/.test(
        n
      ),
    'Reserved build variable name'
  )
const name = buildVariableName
const value = z
  .string()
  .max(8192)
  .refine((v) => !v.includes('\0') && Buffer.from(v).toString('utf8') === v)
export const buildEnvironmentDraft = z
  .array(z.object({ name, secret: z.boolean(), value: value.optional() }).strict())
  .max(64)
  .refine(
    (items) => new Set(items.map((i) => i.name)).size === items.length,
    'Duplicate build variable name'
  )
export type BuildVariable = { name: string; secret: boolean; value: string }

export function resolveBuildEnvironment(
  input: z.infer<typeof buildEnvironmentDraft>,
  previous: BuildVariable[] = []
): BuildVariable[] {
  const items = input
    .map((entry) => {
      const value =
        entry.value ??
        (entry.secret
          ? previous.find((old) => old.name === entry.name && old.secret)?.value
          : undefined)
      if (value === undefined)
        throw new OfControlError(400, 'A value is required for each new build variable')
      return { name: entry.name, secret: entry.secret, value }
    })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
  if (Buffer.byteLength(JSON.stringify(items)) > 64 * 1024)
    throw new OfControlError(400, 'Build environment exceeds 64 KiB')
  return items
}

export function readBuildEnvironment(
  cipher: SecretsCipher,
  stored: string | null,
  context: SecretEncryptionContext
): BuildVariable[] {
  if (!stored) return []
  if (!cipher.isEncrypted(stored)) throw new Error('Invalid stored build environment')
  return resolveBuildEnvironment(
    buildEnvironmentDraft.parse(JSON.parse(cipher.decrypt(stored, context)))
  )
}
export function sealBuildEnvironment(
  cipher: SecretsCipher,
  items: BuildVariable[],
  context: SecretEncryptionContext
): string | null {
  return items.length ? cipher.encrypt(JSON.stringify(items), context) : null
}

/** Names of the sealed entries marked secret. Public build arguments may
 * never reuse one of these names: build arguments are visible in image
 * metadata, while a secret is delivered only as a memory-only claim value
 * (image build pipeline §6). */
export function secretBuildVariableNames(items: readonly BuildVariable[]): Set<string> {
  return new Set(items.filter((item) => item.secret).map((item) => item.name))
}
