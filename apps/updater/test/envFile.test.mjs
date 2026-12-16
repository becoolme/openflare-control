import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readEnvValue, upsertEnvValue, writeEnvAtomic } from '../lib/envFile.mjs'

test('readEnvValue strips inline comments like Compose dotenv', () => {
  // Unquoted inline comment.
  assert.equal(
    readEnvValue('OPENFLARE_IMAGE_TAG=v1.2.3 # pinned\n', 'OPENFLARE_IMAGE_TAG'),
    'v1.2.3'
  )
  assert.equal(
    readEnvValue('OPENFLARE_IMAGE_TAG=v1.2.3\t# pinned\n', 'OPENFLARE_IMAGE_TAG'),
    'v1.2.3'
  )
  // Trailing comment after a closing quote (both quote kinds).
  assert.equal(
    readEnvValue('OPENFLARE_IMAGE_TAG="v1.2.3" # pinned\n', 'OPENFLARE_IMAGE_TAG'),
    'v1.2.3'
  )
  assert.equal(
    readEnvValue("OPENFLARE_IMAGE_TAG='v1.2.3' # pinned\n", 'OPENFLARE_IMAGE_TAG'),
    'v1.2.3'
  )
  // A `#` inside quotes is part of the value, as is one with no space before it.
  assert.equal(
    readEnvValue('OPENFLARE_IMAGE_TAG="v1 # pinned" # real\n', 'OPENFLARE_IMAGE_TAG'),
    'v1 # pinned'
  )
  assert.equal(readEnvValue('OPENFLARE_IMAGE_TAG=v1#pinned\n', 'OPENFLARE_IMAGE_TAG'), 'v1#pinned')
  // A comment right after `=` is an empty value; trailing blanks are trimmed.
  assert.equal(readEnvValue('OPENFLARE_IMAGE_TAG= # pinned\n', 'OPENFLARE_IMAGE_TAG'), '')
  assert.equal(readEnvValue('OPENFLARE_IMAGE_TAG=v1.2.3   \n', 'OPENFLARE_IMAGE_TAG'), 'v1.2.3')
})

test('readEnvValue ignores commented lines', () => {
  assert.equal(readEnvValue('# OPENFLARE_IMAGE_TAG=v1\nA=b\n', 'OPENFLARE_IMAGE_TAG'), null)
  assert.equal(readEnvValue('OPENFLARE_IMAGE_TAG=v2\n', 'OPENFLARE_IMAGE_TAG'), 'v2')
})

test('upsert activates a commented image tag without touching secrets', () => {
  const input =
    '# Generated\nPLANE_ADMIN_TOKEN=secret-value\n# OPENFLARE_IMAGE_TAG=v0.7.4\nCONSOLE_AUTH_PASSWORD=secret\n'
  const out = upsertEnvValue(input, 'OPENFLARE_IMAGE_TAG', 'v0.7.5')
  assert.equal(readEnvValue(out, 'OPENFLARE_IMAGE_TAG'), 'v0.7.5')
  assert.ok(out.includes('PLANE_ADMIN_TOKEN=secret-value\n'))
  assert.ok(out.includes('CONSOLE_AUTH_PASSWORD=secret\n'))
  assert.ok(!out.includes('# OPENFLARE_IMAGE_TAG'))
})

test('upsert appends a missing key with trailing newline', () => {
  assert.equal(
    upsertEnvValue('A=b', 'OPENFLARE_IMAGE_TAG', 'v1.0.0'),
    'A=b\nOPENFLARE_IMAGE_TAG=v1.0.0\n'
  )
})

test('upsert rejects duplicate active keys rather than choosing one silently', () => {
  assert.throws(
    () =>
      upsertEnvValue(
        'OPENFLARE_IMAGE_TAG=v1.0.0\nOPENFLARE_IMAGE_TAG=v1.0.1\n',
        'OPENFLARE_IMAGE_TAG',
        'v1.0.2'
      ),
    /duplicate active OPENFLARE_IMAGE_TAG/
  )
})

test('atomic env write preserves unrelated bytes and file mode', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-env-file-'))
  const file = join(dir, '.env')
  const before = '# heading\nPLANE_ADMIN_TOKEN=secret\nOPENFLARE_IMAGE_TAG=v1.0.0\n# tail\n'
  await writeFile(file, before, { mode: 0o640 })
  await chmod(file, 0o640)

  await writeEnvAtomic(file, upsertEnvValue(before, 'OPENFLARE_IMAGE_TAG', 'v1.1.0'))

  assert.equal(
    await readFile(file, 'utf8'),
    '# heading\nPLANE_ADMIN_TOKEN=secret\nOPENFLARE_IMAGE_TAG=v1.1.0\n# tail\n'
  )
  assert.equal((await stat(file)).mode & 0o777, 0o640)
})
