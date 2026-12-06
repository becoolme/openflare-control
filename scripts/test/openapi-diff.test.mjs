// Breaking-change rules of scripts/openapi-diff.mjs, plus a self-diff of the
// committed docs/openapi.json.
//
//   node --test scripts/test/openapi-diff.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { diffOpenApi, main } from '../openapi-diff.mjs'

const ROOT = new URL('../../', import.meta.url)

function spec({ team = {}, body, params, extraPaths = {}, responses } = {}) {
  return {
    openapi: '3.1.0',
    info: { title: 't', version: 'v1' },
    paths: {
      '/api/v1/teams/{teamId}': {
        get: {
          parameters: params ?? [{ name: 'teamId', in: 'path', required: true }],
          responses: responses ?? {
            200: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: { data: { $ref: '#/components/schemas/Team' } },
                    required: ['data'],
                  },
                },
              },
            },
            default: { $ref: '#/components/responses/Error' },
          },
        },
        patch: {
          requestBody: body ?? {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { name: { type: 'string' }, tags: { type: 'array' } },
                  additionalProperties: false,
                },
              },
            },
          },
          responses: { 200: { description: 'ok' } },
        },
      },
      ...extraPaths,
    },
    components: {
      responses: { Error: { description: 'error' } },
      schemas: {
        Team: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            owner: {
              anyOf: [
                {
                  type: 'object',
                  properties: { id: { type: 'string' }, email: { type: 'string' } },
                  required: ['id'],
                },
                { type: 'null' },
              ],
            },
            members: {
              type: 'array',
              items: { type: 'object', properties: { id: { type: 'string' } } },
            },
            ...team.properties,
          },
          required: team.required ?? ['id', 'name'],
        },
      },
    },
  }
}

const clone = (value) => structuredClone(value)

test('identical specs and pure additions are not breaking', () => {
  const base = spec()
  assert.deepEqual(diffOpenApi(base, clone(base)).breaking, [])

  const head = spec({
    team: { properties: { slug: { type: 'string' } } },
    extraPaths: { '/api/v1/teams': { post: { responses: { 201: { description: 'ok' } } } } },
  })
  head.paths['/api/v1/teams/{teamId}'].patch.requestBody.content[
    'application/json'
  ].schema.properties.color = { type: 'string' }
  head.paths['/api/v1/teams/{teamId}'].get.parameters.push({
    name: 'expand',
    in: 'query',
    required: false,
  })
  const result = diffOpenApi(base, head)
  assert.deepEqual(result.breaking, [])
  assert.deepEqual(result.added, ['POST /api/v1/teams'])
})

test('removed operations and removed 2xx responses are breaking', () => {
  const base = spec()
  const head = clone(base)
  delete head.paths['/api/v1/teams/{teamId}'].patch
  head.paths['/api/v1/teams/{teamId}'].get.responses = {
    201: head.paths['/api/v1/teams/{teamId}'].get.responses[200],
  }
  assert.deepEqual(diffOpenApi(base, head).breaking, [
    'GET /api/v1/teams/{teamId}: response 200 removed',
    'operation removed: PATCH /api/v1/teams/{teamId}',
  ])
})

test('removed response fields are breaking, through $ref, anyOf and array items', () => {
  const base = spec()
  const head = clone(base)
  const team = head.components.schemas.Team
  delete team.properties.name
  delete team.properties.owner.anyOf[0].properties.email
  delete team.properties.members.items.properties.id
  assert.deepEqual(diffOpenApi(base, head).breaking, [
    'GET /api/v1/teams/{teamId}: response field removed: response 200.data.name',
    'GET /api/v1/teams/{teamId}: response field removed: response 200.data.owner.email',
    'GET /api/v1/teams/{teamId}: response field removed: response 200.data.members[].id',
  ])
})

test('a response field that stops being required is breaking', () => {
  const base = spec()
  const head = spec({ team: { required: ['id'] } })
  assert.deepEqual(diffOpenApi(base, head).breaking, [
    'GET /api/v1/teams/{teamId}: response field no longer required: response 200.data.name',
  ])
})

test('newly required request fields, parameters and bodies are breaking', () => {
  const optionalBody = {
    required: false,
    content: {
      'application/json': {
        schema: { type: 'object', properties: { name: { type: 'string' } } },
      },
    },
  }
  const base = spec({ body: optionalBody })
  const head = clone(base)
  const patch = head.paths['/api/v1/teams/{teamId}'].patch
  patch.requestBody.required = true
  patch.requestBody.content['application/json'].schema.required = ['name']
  head.paths['/api/v1/teams/{teamId}'].get.parameters.push({
    name: 'cellId',
    in: 'query',
    required: true,
  })
  assert.deepEqual(diffOpenApi(base, head).breaking, [
    'GET /api/v1/teams/{teamId}: parameter newly required: query:cellId',
    'PATCH /api/v1/teams/{teamId}: request body newly required',
    'PATCH /api/v1/teams/{teamId}: request field newly required: request.name',
  ])
})

test('dropping a field from a strict request schema is breaking; from a loose one it is not', () => {
  const base = spec()
  const strict = clone(base)
  delete strict.paths['/api/v1/teams/{teamId}'].patch.requestBody.content['application/json'].schema
    .properties.tags
  assert.deepEqual(diffOpenApi(base, strict).breaking, [
    'PATCH /api/v1/teams/{teamId}: request field removed: request.tags',
  ])

  const loose = clone(strict)
  delete loose.paths['/api/v1/teams/{teamId}'].patch.requestBody.content['application/json'].schema
    .additionalProperties
  assert.deepEqual(diffOpenApi(base, loose).breaking, [])
})

test('an optional body on an operation that took none is an addition; a required one is not', () => {
  const base = spec()
  delete base.paths['/api/v1/teams/{teamId}'].patch.requestBody
  const optional = spec()
  optional.paths['/api/v1/teams/{teamId}'].patch.requestBody.required = false
  assert.deepEqual(diffOpenApi(base, optional).breaking, [])
  assert.deepEqual(diffOpenApi(base, spec()).breaking, [
    'PATCH /api/v1/teams/{teamId}: request body newly required',
  ])
})

test('CLI exits 1 on a break, 0 otherwise, and skips a ref without a spec', () => {
  const dir = mkdtempSync(join(tmpdir(), 'openapi-diff-'))
  const basePath = join(dir, 'base.json')
  const headPath = join(dir, 'head.json')
  const base = spec()
  writeFileSync(basePath, JSON.stringify(base))
  writeFileSync(headPath, JSON.stringify(base))
  assert.equal(main([basePath, headPath]), 0)

  const head = clone(base)
  delete head.paths['/api/v1/teams/{teamId}'].get
  writeFileSync(headPath, JSON.stringify(head))
  assert.equal(main([basePath, headPath]), 1)

  // The empty tree object exists in every git repository and has no spec.
  assert.equal(main(['--base-ref', '4b825dc642cb6eb9a060e54bf8d69288fbee4904', headPath]), 0)
  assert.equal(main([]), 2)
})

test('the committed spec is self-consistent and every $ref resolves', () => {
  const committed = JSON.parse(readFileSync(new URL('docs/openapi.json', ROOT), 'utf8'))
  const result = diffOpenApi(committed, committed)
  assert.deepEqual(result.breaking, [])
  assert.deepEqual(result.added, [])
})
