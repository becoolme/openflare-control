// Static validation of the thin MCP agent plugin manifest. The manifest is a
// public artifact: it must declare only the remote endpoint and metadata, and
// must never contain credentials, tenant data or bundled guide text.
//
//   node --test scripts/test/mcp-plugin-manifest.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const manifestPath = join(root, 'integrations/mcp-plugin/plugin.json')
const schemaPath = join(root, 'integrations/mcp-plugin/plugin.schema.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const schema = JSON.parse(readFileSync(schemaPath, 'utf8'))

const CREDENTIAL_KEY = /(token|password|credential|private[_-]?key|api[_-]?key|authorization)/i
const CREDENTIAL_VALUE =
  /(ofk_[0-9a-f]{48}|ofm_[0-9a-f]{64}|ofw_[0-9a-f]{64}|mcp_at_[A-Za-z0-9_-]+|Bearer\s+[A-Za-z0-9._~-]{16,})/
const PLACEHOLDER_URL = /^\$\{[A-Z][A-Z0-9_]*\}$/

function walk(value, path = '') {
  if (Array.isArray(value)) return value.flatMap((entry, index) => walk(entry, `${path}[${index}]`))
  if (!value || typeof value !== 'object') return [{ path, value }]
  return Object.entries(value).flatMap(([key, entry]) => walk(entry, path ? `${path}.${key}` : key))
}

test('manifest declares a versioned, OAuth-protected remote MCP endpoint', () => {
  assert.equal(manifest.schemaVersion, 1)
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/)
  assert.equal(manifest.license, 'MIT')
  assert.equal(manifest.injectionGuidance, true)
  assert.equal(manifest.guides.resourceUriPrefix, 'openflare://guides/')
  assert.equal(manifest.guides.promptPrefix, 'openflare-')

  const servers = Object.entries(manifest.mcpServers)
  assert.equal(servers.length, 1)
  const [, server] = servers[0]
  assert.equal(server.type, 'streamable-http')
  assert.equal(server.auth, 'oauth')
  assert.deepEqual(server.scopes, ['mcp'])
  assert.match(server.url, PLACEHOLDER_URL)

  const variable = server.url.slice(2, -1)
  const config = manifest.configuration[variable]
  assert.ok(config, `configuration must describe ${variable}`)
  assert.equal(config.required, true)
  assert.equal(config.secret, false)
  assert.equal(config.format, 'uri')
})

test('manifest contains no credentials, tenant data or bundled guide bodies', () => {
  const entries = walk(manifest)
  for (const { path, value } of entries) {
    if (typeof value !== 'string') continue
    assert.doesNotMatch(value, CREDENTIAL_VALUE, `credential-shaped value at ${path}`)
    assert.doesNotMatch(path, CREDENTIAL_KEY, `credential-named field at ${path}`)
  }
  const text = JSON.stringify(manifest)
  assert.doesNotMatch(text, /"markdown"\s*:/)
  assert.doesNotMatch(text, /"guides"\s*:\s*\[/)
})

test('manifest schema is a valid JSON Schema object covering required metadata', () => {
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema')
  assert.equal(schema.type, 'object')
  assert.equal(schema.additionalProperties, false)
  for (const key of ['name', 'version', 'mcpServers', 'configuration', 'guides']) {
    assert.ok(schema.required.includes(key), `schema must require ${key}`)
    assert.ok(schema.properties[key], `schema must define ${key}`)
  }
})
