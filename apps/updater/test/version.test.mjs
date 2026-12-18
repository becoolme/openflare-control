import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { composeDefaultImageTag, detectConfiguredVersion } from '../lib/version.mjs'

test('composeDefaultImageTag reads the interpolation default', () => {
  assert.equal(
    composeDefaultImageTag('image: ghcr.io/x/openflare-plane:${OPENFLARE_IMAGE_TAG:-v0.7.4}'),
    'v0.7.4'
  )
})

test('env image tag wins over the compose default and validity is explicit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-version-'))
  try {
    await writeFile(
      join(dir, 'docker-compose.all-in-one.yml'),
      'image: x:${OPENFLARE_IMAGE_TAG:-v0.7.4}\n'
    )
    const envFile = join(dir, 'external.env')
    await writeFile(envFile, '')
    assert.deepEqual(await detectConfiguredVersion(dir, undefined, envFile), {
      version: 'v0.7.4',
      source: 'compose-default',
      valid: true,
    })
    await writeFile(envFile, 'OPENFLARE_IMAGE_TAG=dev-local\n')
    assert.deepEqual(await detectConfiguredVersion(dir, undefined, envFile), {
      version: 'dev-local',
      source: 'env',
      valid: false,
    })
    await writeFile(envFile, 'OPENFLARE_IMAGE_TAG=v0.8.0-rc.1\n')
    assert.equal((await detectConfiguredVersion(dir, undefined, envFile)).valid, false)
    assert.equal((await detectConfiguredVersion(dir, undefined, envFile, 'rc')).valid, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
