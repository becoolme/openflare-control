// Host-state convergence for the all-in-one reconcile hook (#2283): paths
// compose needs on the host that an older install may lack. Each one is
// declared in scripts/upgrade/host-state.json with source "reconcile".
import { chmodSync, lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { fail } from './all-in-one-reconcile-ingress.mjs'

// Host paths compose depends on that this hook converges on upgrade, keyed the
// way scripts/upgrade/host-state.json declares them (source "reconcile").
// scripts/test/upgrade-host-state.test.mjs keeps the two in step; reconcile
// itself converges postgres_password (ensurePostgresPasswordSecret).
export const RECONCILED_HOST_PATHS = Object.freeze([
  '${OPENFLARE_CONFIG_ROOT}/acme-ca',
  '${OPENFLARE_CONFIG_ROOT}/secrets/postgres_password',
])

// Traefik bind-mounts <config root>/acme-ca with create_host_path: false, so
// compose refuses to start it when the directory is missing. The installer
// creates it, but an install whose config root predates that step (or lost
// the empty directory in a manual restore) would fail the Traefik recreate in
// the middle of an upgrade. Create it add-only, like a fresh install does
// (0750; storage-init then hands it to the state group). An existing directory
// is left exactly as it is: its mode and contents belong to the installer's
// --acme-ca-certificates handling, and the upgrade only needs it to exist.
export function ensureAcmeCaDirectory(input) {
  const path = join(input.configRoot, 'acme-ca')
  let info
  try {
    info = lstatSync(path)
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      fail(
        'E_RECONCILE_PATH',
        `unable to inspect ACME CA directory ${path}: ${error instanceof Error ? error.message : String(error)}`
      )
    }
    try {
      mkdirSync(path, { mode: 0o750 })
    } catch (mkdirError) {
      if (mkdirError?.code !== 'EEXIST') throw mkdirError
      return ensureAcmeCaDirectory(input)
    }
    chmodSync(path, 0o750)
    return { path, created: true }
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    fail('E_RECONCILE_PATH', `ACME CA path is not a real directory: ${path}`)
  }
  return { path, created: false }
}
