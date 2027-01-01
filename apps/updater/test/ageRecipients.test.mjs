import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseAgeRecipients } from '../lib/ageRecipients.mjs'

const A = 'age1' + 'q'.repeat(58)
const B = 'age1' + 'p'.repeat(58)
const SSH = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'

test('empty or unset recipients mean no encryption', () => {
  assert.deepEqual(parseAgeRecipients(null), [])
  assert.deepEqual(parseAgeRecipients(''), [])
  assert.deepEqual(parseAgeRecipients(' , \n# comment\n'), [])
})

test('recipients are trimmed, deduplicated and ssh comments dropped', () => {
  assert.deepEqual(parseAgeRecipients(` ${A} , ${SSH} ops@laptop ,${A}\n${B}`), [A, SSH, B])
})

test('an identity is refused without echoing it', () => {
  const identity = 'AGE-SECRET-KEY-1' + 'Z'.repeat(58)
  assert.throws(
    () => parseAgeRecipients(identity),
    (error) => /holds an age identity/.test(error.message) && !error.message.includes('ZZZZ')
  )
})

test('garbage is refused', () => {
  assert.throws(() => parseAgeRecipients('age1short'), /not an age recipient/)
})

test('the recipient shape stays in lockstep with the backup-runner parser', () => {
  const shape = (path) =>
    /const AGE_RECIPIENT = (.*)$/m.exec(readFileSync(new URL(path, import.meta.url), 'utf8'))[1]
  assert.equal(
    shape('../lib/ageRecipients.mjs'),
    shape('../../backup-runner/lib/config.mjs'),
    'updater and backup-runner must accept exactly the same recipients'
  )
})
