import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { createCatalogServer } from '../lib/catalogServer.mjs'

const runnerToken = 'catalog-server-test-runner-token'

function bearer() {
  const digest = createHmac('sha256', runnerToken).update('openflare/git-catalog/v1').digest('hex')
  return 'Bearer ' + digest
}

/**
 * @param {{ appId: string, appInfo?: () => Promise<unknown>, installation?: (id: string) => Promise<unknown> }} github
 * @param {(base: string) => Promise<void>} fn
 */
async function withServer(github, fn) {
  const server = /** @type {any} */ (createCatalogServer(/** @type {any} */ (github), runnerToken))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  try {
    await fn(`http://127.0.0.1:${address.port}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('catalog app scope returns the configured App slug', async () => {
  await withServer(
    {
      appId: '12345',
      async appInfo() {
        return { id: '12345', slug: 'openflare-test-app' }
      },
    },
    async (base) => {
      const res = await fetch(`${base}/catalog?scope=app`, {
        headers: { authorization: bearer() },
      })
      assert.equal(res.status, 200)
      assert.deepEqual(await res.json(), { id: '12345', slug: 'openflare-test-app' })
    }
  )
})

test('catalog installation scope returns one installation and validates the id', async () => {
  /** @type {string[]} */
  const seen = []
  await withServer(
    {
      appId: '12345',
      /** @param {string} id */
      async installation(id) {
        seen.push(id)
        return {
          installationId: id,
          appId: '12345',
          accountLogin: 'openflare-org',
          accountType: 'Organization',
          status: 'ACTIVE',
        }
      },
    },
    async (base) => {
      const res = await fetch(`${base}/catalog?scope=installation&installationId=98765`, {
        headers: { authorization: bearer() },
      })
      assert.equal(res.status, 200)
      assert.equal(/** @type {any} */ (await res.json()).installationId, '98765')
      const invalid = await fetch(`${base}/catalog?scope=installation&installationId=../x`, {
        headers: { authorization: bearer() },
      })
      assert.equal(invalid.status, 400)
      assert.deepEqual(seen, ['98765'])
    }
  )
})

test('catalog scopes still require the runner credential', async () => {
  await withServer(
    {
      appId: '12345',
      async appInfo() {
        return { id: '12345', slug: 'openflare-test-app' }
      },
    },
    async (base) => {
      const res = await fetch(`${base}/catalog?scope=app`)
      assert.equal(res.status, 401)
    }
  )
})
