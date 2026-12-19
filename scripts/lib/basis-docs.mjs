import { existsSync } from 'node:fs'
import path from 'node:path'

/** A narrow file-reference guard for documented real-smoke prerequisites. */
export function checkBasisDocs(definitions, runtimeRoot) {
  const errors = []
  const docs = path.resolve(runtimeRoot, 'docs') + path.sep
  for (const scenario of definitions.flatMap((definition) => definition.scenarios ?? [])) {
    const ref = scenario.basis?.ref
    if (typeof ref !== 'string' || !ref.startsWith('openflare:docs/')) continue
    const relative = ref.slice('openflare:'.length).split('#')[0]
    const file = path.resolve(runtimeRoot, relative)
    if (!file.startsWith(docs) || !file.endsWith('.md') || !existsSync(file))
      errors.push(`${scenario.id}: missing or invalid Runtime basis document ${ref}`)
  }
  return errors
}
