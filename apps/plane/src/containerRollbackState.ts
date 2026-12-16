/**
 * Frozen environment snapshots and key-only diffs for standalone container
 * rollback. Snapshot plaintext exists only inside one plane transaction; the
 * stored copy is sealed with the same at-rest cipher as container secrets.
 */
import { z } from 'zod'
import type { SecretsCipher } from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'
import { envName, envValue, type ContainerSpec } from './containerSpec.js'
import type { ContainerRollbackEnvDiff } from './containerRollbackPlanner.js'

export interface ContainerSecretValue {
  name: string
  value: string
  asFile: boolean
}

const snapshotVar = z.object({ name: envName, value: envValue }).strict()
const snapshotSecret = z.object({ name: envName, value: envValue, asFile: z.boolean() }).strict()

export const frozenContainerEnvSnapshotSchema = z
  .object({
    version: z.literal(1),
    vars: z.array(snapshotVar),
    secrets: z.array(snapshotSecret),
  })
  .strict()

export type FrozenContainerEnvSnapshot = z.infer<typeof frozenContainerEnvSnapshotSchema>

interface EnvStateEntry {
  kind: 'var' | 'secret'
  value: string
  asFile: boolean
}

const byName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name)

/** Canonical frozen environment at one deployment. `spec.env` is already the
 * resolved var list; current secret values are supplied decrypted by the caller. */
export function buildEnvSnapshot(
  spec: Pick<ContainerSpec, 'env'>,
  secrets: readonly ContainerSecretValue[]
): FrozenContainerEnvSnapshot {
  return {
    version: 1,
    vars: spec.env.map((entry) => ({ name: entry.name, value: entry.value })).sort(byName),
    secrets: secrets
      .map((entry) => ({ name: entry.name, value: entry.value, asFile: entry.asFile }))
      .sort(byName),
  }
}

export function encryptEnvSnapshot(
  cipher: SecretsCipher,
  snapshot: FrozenContainerEnvSnapshot,
  snapshotId: string
): string {
  return cipher.encrypt(JSON.stringify(snapshot), secretContexts.containerEnvSnapshot(snapshotId))
}

export function decryptEnvSnapshot(
  cipher: SecretsCipher,
  ciphertext: string,
  snapshotId: string
): FrozenContainerEnvSnapshot {
  return frozenContainerEnvSnapshotSchema.parse(
    JSON.parse(cipher.decrypt(ciphertext, secretContexts.containerEnvSnapshot(snapshotId)))
  )
}

export function envSnapshotKeys(snapshot: FrozenContainerEnvSnapshot): string[] {
  return [
    ...snapshot.vars.map((entry) => entry.name),
    ...snapshot.secrets.map((entry) => entry.name),
  ].sort()
}

function stateOf(snapshot: FrozenContainerEnvSnapshot): Map<string, EnvStateEntry> {
  const out = new Map<string, EnvStateEntry>()
  for (const entry of snapshot.vars)
    out.set(entry.name, { kind: 'var', value: entry.value, asFile: false })
  for (const entry of snapshot.secrets)
    out.set(entry.name, { kind: 'secret', value: entry.value, asFile: entry.asFile })
  return out
}

/** Live environment state in the same shape as a frozen snapshot. */
export function currentEnvSnapshot(
  spec: Pick<ContainerSpec, 'env'>,
  secrets: readonly ContainerSecretValue[]
): FrozenContainerEnvSnapshot {
  return buildEnvSnapshot(spec, secrets)
}

function sameEntry(a: EnvStateEntry, b: EnvStateEntry): boolean {
  return a.kind === b.kind && a.value === b.value && a.asFile === b.asFile
}

/** Diff frozen against current, returning key names only. */
export function diffEnvironment(
  frozen: FrozenContainerEnvSnapshot,
  current: FrozenContainerEnvSnapshot
): ContainerRollbackEnvDiff {
  const before = stateOf(frozen)
  const now = stateOf(current)
  const frozenWins: string[] = []
  const removedSince: string[] = []
  const addedSince: string[] = []
  for (const [key, frozenEntry] of before) {
    const currentEntry = now.get(key)
    if (!currentEntry) removedSince.push(key)
    else if (!sameEntry(frozenEntry, currentEntry)) frozenWins.push(key)
  }
  for (const key of now.keys()) if (!before.has(key)) addedSince.push(key)
  return {
    frozenWins: frozenWins.sort(),
    removedSince: removedSince.sort(),
    addedSince: addedSince.sort(),
  }
}

/** Return the frozen deployment spec with its authoritative frozen var list.
 * The spec already carries the resolved non-secret configuration; the snapshot
 * is authoritative for environment values because secrets joined the same
 * namespace outside the spec table. */
export function specWithFrozenEnv(
  spec: ContainerSpec,
  snapshot: FrozenContainerEnvSnapshot
): ContainerSpec {
  return {
    ...spec,
    env: snapshot.vars.map((entry) => ({ name: entry.name, value: entry.value })),
  }
}
