import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
export function bindingSmokeDigest(root) {
  const digest = createHash('sha256')
  for (const file of [
    'scripts/e2e-binding-smoke-matrix.mjs',
    'scripts/lib/binding-smoke-evidence.mjs',
    'scripts/lib/binding-recipes.mjs',
    'scripts/lib/live-recipes.mjs',
    'scripts/lib/metric-delta.mjs',
    'scripts/contract-upstream-fixture.mjs',
    'scripts/contract-provider-fixture.sh',
    'scripts/contract-controller-fixture.sh',
    '.github/docker-compose.contract-matrix.yml',
    'docker-compose.all-in-one.yml',
    'deploy/docker/all-in-one/init-cell.mjs',
    'deploy/docker/all-in-one/config/cell-controller.toml',
    'scripts/lib/ingress-request.mjs',
    'scripts/lib/team-fixture.mjs',
    'scripts/lib/publication-convergence.mjs',
    'scripts/verify-json-bindings.mjs',
    'scripts/verify-browser-run.mjs',
    'scripts/verify-hyperdrive.mjs',
    'scripts/verify-extended-bindings.mjs',
    'contract/definitions/extended-binding-smokes.v1.json',
  ]) {
    digest.update(file)
    digest.update('\0')
    digest.update(readFileSync(path.join(root, file)))
    digest.update('\0')
  }
  return digest.digest('hex')
}
