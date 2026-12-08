// Tokens passed to curl with -H/--header land in the process argument list,
// which every local user can read through `ps` or /proc/<pid>/cmdline while
// the request runs. Feed authorization headers through stdin (`-H @-`) and
// keep this guard so the argv pattern cannot creep back into the scripts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import http from 'node:http'

const root = new URL('../..', import.meta.url).pathname
const scripts = join(root, 'scripts')

/** Every shell script below `dir`, recursively (skipping node_modules). */
function shellScripts(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : shellScripts(path)
    return /\.(sh|bash)$/.test(entry.name) ? [path] : []
  })
}

// `-H "authorization: Bearer ${TOKEN}"` and `--header=Authorization: Bearer $TOKEN`
// both put the credential in argv. Only shell expansions are interesting: a
// literal placeholder is not a credential.
const headerTokenInArgv = /(?:^|\s)(?:-H|--header)[\s=]*["']?authorization:\s*bearer\s+\$/i

test('no shell script passes a bearer token to curl through -H', () => {
  const offenders = []
  for (const file of shellScripts(scripts)) {
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, index) => {
        if (headerTokenInArgv.test(line)) {
          offenders.push(`${file}:${index + 1}: ${line.trim()}`)
        }
      })
  }
  assert.deepEqual(
    offenders,
    [],
    `pass authorization headers to curl on stdin (-H @-) instead:\n${offenders.join('\n')}`
  )
})

test('curl reads an authorization header from stdin', async () => {
  let seen = ''
  const server = http.createServer((req, res) => {
    seen = req.headers.authorization ?? ''
    res.writeHead(200, { 'content-type': 'text/plain' }).end('ok')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address()
  try {
    const child = spawn(
      'bash',
      [
        '-c',
        `printf 'authorization: Bearer stdin-secret\\n' | curl -sS -H @- 'http://127.0.0.1:${port}/'`,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    )
    let out = ''
    let err = ''
    child.stdout.on('data', (c) => (out += c))
    child.stderr.on('data', (c) => (err += c))
    const code = await new Promise((resolve, reject) => {
      child.on('error', reject)
      child.on('close', resolve)
    })
    assert.equal(code, 0, err)
    assert.equal(out, 'ok')
    assert.equal(seen, 'Bearer stdin-secret')
  } finally {
    server.closeAllConnections?.()
    server.close()
  }
})
