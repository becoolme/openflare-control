import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { after, before, test } from 'node:test'

const execFileAsync = promisify(execFile)
const root = new URL('../..', import.meta.url).pathname
const script = join(root, 'scripts/domain-connect-key.mjs')

let dir
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'openflare-domain-connect-key-'))
})
after(async () => {
  await rm(dir, { recursive: true, force: true })
})

const recordLines = (stdout) => stdout.split('\n').filter((line) => line.startsWith('p='))
const recordData = (records) => records.map((line) => /,d=(.*)$/.exec(line)[1]).join('')

test('generate writes a 0600 RSA key and publishable TXT records', async () => {
  const keyFile = join(dir, 'key.pem')
  const { stdout } = await execFileAsync(process.execPath, [
    script,
    'generate',
    '--out',
    keyFile,
    '--key-name',
    '_dcpubkeyv1',
    '--domain',
    'domainconnect.example',
  ])
  const pem = await readFile(keyFile, 'utf8')
  assert.match(pem, /BEGIN PRIVATE KEY/)
  assert.equal((await stat(keyFile)).mode & 0o777, 0o600)
  assert.match(stdout, /_dcpubkeyv1\.domainconnect\.example/)

  const records = recordLines(stdout)
  assert.ok(records.length >= 2)
  for (const line of records) assert.ok(line.length <= 255, `record too long: ${line.length}`)
  assert.deepEqual(
    records.map((line) => /^p=(\d+),a=RS256,/.exec(line)[1]),
    records.map((_, index) => String(index + 1))
  )
  const expected = createPublicKey(createPrivateKey(pem))
    .export({ type: 'spki', format: 'der' })
    .toString('base64')
  assert.equal(recordData(records), expected)
})

test('records prints the same TXT records for an existing key', async () => {
  const keyFile = join(dir, 'key.pem')
  const { stdout } = await execFileAsync(process.execPath, [script, 'records', '--key', keyFile])
  const pem = await readFile(keyFile, 'utf8')
  const expected = createPublicKey(createPrivateKey(pem))
    .export({ type: 'spki', format: 'der' })
    .toString('base64')
  assert.equal(recordData(recordLines(stdout)), expected)
})
