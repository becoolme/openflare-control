import fs from 'node:fs'
import path from 'node:path'

/** Resolve the runtime checkout explicitly. A contract gate must never guess
 * one of the many sibling source/worktree copies that may exist on a developer
 * machine; doing so would make evidence non-reproducible. */
export function requireRuntimeRoot(root = process.cwd()) {
  const configured =
    process.env.OPENFLARE_CONTRACT_MATRIX_RUNTIME_DIR ?? process.env.OPENFLARE_RUNTIME_DIR
  if (!configured) {
    throw new Error(
      'runtime checkout is not configured; set OPENFLARE_CONTRACT_MATRIX_RUNTIME_DIR ' +
        '(or OPENFLARE_RUNTIME_DIR) to the intended openflare runtime repository'
    )
  }
  const resolved = path.resolve(root, configured)
  if (
    !fs.existsSync(path.join(resolved, 'snapshot-protocol')) ||
    !['vrt-config', 'of-config'].some((name) => fs.existsSync(path.join(resolved, name)))
  ) {
    throw new Error(`runtime checkout is invalid or incomplete: ${resolved}`)
  }
  return resolved
}
