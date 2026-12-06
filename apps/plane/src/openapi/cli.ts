// Regenerate (or, with --check, verify) the committed docs/openapi.json.
//
//   pnpm sync:openapi    rewrite docs/openapi.json from the registered routes
//   pnpm check:openapi   exit 1 when the committed file has drifted (CI)
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createAdminApp } from '../admin/index.js'
import { buildOpenApiDocument, serializeOpenApiDocument } from './document.js'

const target = fileURLToPath(new URL('../../../../docs/openapi.json', import.meta.url))
// Route registration needs no database; nothing here is ever executed.
const app = createAdminApp({
  pool: {} as never,
  secrets: { encrypt: (v: string) => v, decrypt: (v: string) => v },
} as never)
const next = serializeOpenApiDocument(buildOpenApiDocument(app))

let current = ''
try {
  current = readFileSync(target, 'utf8')
} catch {
  // first generation
}

if (process.argv.includes('--check')) {
  if (current !== next) {
    console.error('openapi: DRIFT — docs/openapi.json does not match the registered routes')
    console.error('openapi: run `pnpm sync:openapi` and commit the result')
    process.exit(1)
  }
  console.log('openapi: docs/openapi.json is up to date')
} else if (current === next) {
  console.log('openapi: docs/openapi.json already up to date')
} else {
  writeFileSync(target, next)
  console.log('openapi: wrote docs/openapi.json')
}
