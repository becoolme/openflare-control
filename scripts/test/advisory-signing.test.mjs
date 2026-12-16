import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { after, before, test } from 'node:test'
import {
  BUNDLED_ADVISORY_KEYS,
  parseAndVerifyAdvisoryFeed,
} from '../../packages/advisory-feed/index.mjs'

const execFileAsync = promisify(execFile)
const root = new URL('../..', import.meta.url).pathname
const script = join(root, 'scripts/release/sign-advisories.mjs')
let dir
let keyA
let keyB
let publicA

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'openflare-sign-advisories-'))
  keyA = generateKeyPairSync('ed25519')
  keyB = generateKeyPairSync('ed25519')
  publicA = keyA.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  await mkdir(join(dir, 'advisories'))
  await writeFile(
    join(dir, 'advisories/OF-2026-0001.json'),
    JSON.stringify({
      id: 'OF-2026-0001',
      title: 'Upgrade required',
      summary: 'A remote issue affects this release.',
      severity: 'high',
      announce: 'banner',
      affects: '>=0.9.0 <0.11.2',
      fixedIn: '0.11.2',
    })
  )
  await writeFile(join(dir, 'keys.json'), JSON.stringify({ 'test-key': publicA }))
  await writeFile(join(dir, 'key-a.pem'), keyA.privateKey.export({ format: 'pem', type: 'pkcs8' }))
  await writeFile(join(dir, 'key-b.pem'), keyB.privateKey.export({ format: 'pem', type: 'pkcs8' }))
})

after(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function sign({ keyFile, out = 'feed.json', source = 'advisories', revision = '7' }) {
  return execFileAsync(
    process.execPath,
    [
      script,
      '--revision',
      revision,
      '--out',
      join(dir, out),
      '--source',
      join(dir, source),
      '--public-keys',
      join(dir, 'keys.json'),
      '--key-id',
      'test-key',
      '--issued-at',
      '2026-12-07T12:00:00.000Z',
      '--expires-at',
      '2026-12-14T12:00:00.000Z',
      '--allow-unbundled-key',
    ],
    {
      cwd: root,
      env: { ...process.env, OPENFLARE_ADVISORY_SIGNING_KEY_FILE: join(dir, keyFile) },
    }
  )
}

test('signs the advisory directory and verifies against the committed public key file', async () => {
  await sign({ keyFile: 'key-a.pem' })
  const envelope = JSON.parse(await readFile(join(dir, 'feed.json'), 'utf8'))
  const verified = parseAndVerifyAdvisoryFeed(JSON.stringify(envelope), {
    trustedKeys: { 'test-key': publicA },
    now: Date.parse('2026-12-07T12:00:00.000Z'),
  })
  assert.equal(verified.revision, 7)
  assert.equal(verified.feed.advisories[0].fixedIn, '0.11.2')
})

test('fails before publishing when the signing key does not match the public key', async () => {
  await assert.rejects(sign({ keyFile: 'key-b.pem' }), /ADVISORY_FEED_BAD_SIGNATURE|signature/)
})

test('the reviewed public key file matches the keys bundled in the images', async () => {
  const committed = JSON.parse(await readFile(join(root, 'security/advisory-keys.json'), 'utf8'))
  assert.deepEqual(committed, BUNDLED_ADVISORY_KEYS)
})

test('fails on an invalid or unknown advisory field', async () => {
  await writeFile(
    join(dir, 'advisories/OF-2026-0002.json'),
    JSON.stringify({
      id: 'OF-2026-0002',
      title: 'Bad',
      summary: 'Bad',
      severity: 'high',
      announce: 'banner',
      affects: '>=1.0.0',
      unexpected: true,
    })
  )
  await assert.rejects(sign({ keyFile: 'key-a.pem', out: 'bad.json' }), /unknown field/)
  await rm(join(dir, 'advisories/OF-2026-0002.json'))
})
