/**
 * Migration-controlled target/source-shadow metadata. The desired-state projection
 * needs only key names and file-placement flags — never plaintext secret
 * values — so newly created migrations persist this small non-secret slice of
 * the sealed environment snapshot. Values are still decrypted from the sealed
 * snapshot only at render-input time.
 */
import { z } from 'zod'
import { envName } from './containerSpec.js'
import type { FrozenContainerEnvSnapshot } from './containerRollbackState.js'

/** States in which the target cell carries the runnable migration shadow. */
export const CONTAINER_MIGRATION_TARGET_SHADOW_STATES = [
  'deploying',
  'verifying',
  'awaiting-cutover',
  'cutover',
] as const

/** States in which a retained stopped source shadow may still render after
 * placement has moved. The SQL projection additionally requires the armed
 * retention window (`source_cleanup_state='retained' and
 * `source_retain_until > now`, or the indefinite null window of a lost-cell
 * restore) and excludes the canonical placement cell, so a crash before the
 * placement commit never duplicates the ordinary source entry. */
export const CONTAINER_MIGRATION_SOURCE_SHADOW_STATES = ['cutover', 'done'] as const

/** States in which target-cell runtime/report evidence still belongs to the
 * migration. This is wider than the desired-state shadow set on purpose:
 * `rolling-back` must keep accepting target evidence while it proves the
 * shadow is gone, without projecting the shadow again. */
export const CONTAINER_MIGRATION_TARGET_EVIDENCE_STATES = [
  ...CONTAINER_MIGRATION_TARGET_SHADOW_STATES,
  'rolling-back',
] as const

/** States in which the target may receive registry credentials for pre-pull. */
export const CONTAINER_MIGRATION_TARGET_REGISTRY_STATES = [
  'planned',
  'quiescing',
  'moving-data',
  'deploying',
  'verifying',
  'awaiting-cutover',
  'cutover',
] as const

const metaVar = z.object({ name: envName }).strict()
const metaSecret = z.object({ name: envName, asFile: z.boolean() }).strict()

export const containerMigrationEnvSecretMetaSchema = z
  .object({
    version: z.literal(1),
    vars: z.array(metaVar),
    secrets: z.array(metaSecret),
  })
  .strict()

export type ContainerMigrationEnvSecretMeta = z.infer<typeof containerMigrationEnvSecretMetaSchema>

const byName = <T extends { name: string }>(a: T, b: T) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0

export function migrationEnvSecretMetaFromSnapshot(
  snapshot: FrozenContainerEnvSnapshot
): ContainerMigrationEnvSecretMeta {
  return {
    version: 1,
    vars: snapshot.vars.map((entry) => ({ name: entry.name })).sort(byName),
    secrets: snapshot.secrets
      .map((entry) => ({ name: entry.name, asFile: entry.asFile }))
      .sort(byName),
  }
}

export function parseMigrationEnvSecretMeta(
  value: unknown
): ContainerMigrationEnvSecretMeta | null {
  const parsed = containerMigrationEnvSecretMetaSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

function normalizedMeta(meta: ContainerMigrationEnvSecretMeta) {
  return {
    version: meta.version,
    vars: meta.vars.map((entry) => ({ name: entry.name })),
    secrets: meta.secrets.map((entry) => ({ name: entry.name, asFile: entry.asFile })),
  }
}

export function migrationEnvSecretMetaMatchesSnapshot(
  meta: ContainerMigrationEnvSecretMeta,
  snapshot: FrozenContainerEnvSnapshot
): boolean {
  const expected = migrationEnvSecretMetaFromSnapshot(snapshot)
  return JSON.stringify(normalizedMeta(meta)) === JSON.stringify(normalizedMeta(expected))
}

export function migrationShadowEnvKeys(
  specEnv: readonly { name: string }[],
  meta: ContainerMigrationEnvSecretMeta
): string[] {
  return [...specEnv.map((entry) => entry.name), ...meta.secrets.map((entry) => entry.name)].sort()
}
