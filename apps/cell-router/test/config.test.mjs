import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig } from '../lib/config.mjs'

const TOKEN = 'e'.repeat(32)

test('loadConfig bounds the route-index response size', () => {
  const config = loadConfig({ EDGE_TOKEN: TOKEN })
  assert.equal(config.maxRouteIndexBytes, 32 * 1024 * 1024)

  const overridden = loadConfig({ EDGE_TOKEN: TOKEN, EDGE_MAX_ROUTE_INDEX_BYTES: '4096' })
  assert.equal(overridden.maxRouteIndexBytes, 4096)

  assert.throws(
    () => loadConfig({ EDGE_TOKEN: TOKEN, EDGE_MAX_ROUTE_INDEX_BYTES: '0' }),
    /EDGE_MAX_ROUTE_INDEX_BYTES must be between/
  )
  assert.throws(
    () => loadConfig({ EDGE_TOKEN: TOKEN, EDGE_MAX_ROUTE_INDEX_BYTES: '1.5' }),
    /EDGE_MAX_ROUTE_INDEX_BYTES must be an integer/
  )
})
