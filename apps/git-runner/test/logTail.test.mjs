import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildLogTailMetadata,
  LOG_TAIL_MAX_CHARS,
  LOG_TAIL_SERIALIZED_MAX_BYTES,
  logTailText,
  redactedLogTail,
  stripAnsiSequences,
} from '../lib/logTail.mjs'
import { Redactor } from '../lib/redaction.mjs'

const ESC = '\u001b'
const BEL = '\u0007'

test('ANSI/VT escape sequences are stripped without harming plain text', () => {
  assert.equal(stripAnsiSequences('plain output'), 'plain output')
  assert.equal(stripAnsiSequences(`${ESC}[32mgreen${ESC}[0m done`), 'green done')
  assert.equal(stripAnsiSequences(`${ESC}[1;31mbold red${ESC}[m`), 'bold red')
  // OSC sequence terminated by BEL and by ESC-backslash.
  assert.equal(stripAnsiSequences(`${ESC}]0;title${BEL}rest`), 'rest')
  assert.equal(stripAnsiSequences(`${ESC}]8;;http://x${ESC}\\link`), 'link')
  // Lone/truncated escape bytes are dropped, never copied through.
  assert.equal(stripAnsiSequences(`${ESC}tail`), 'tail')
  assert.equal(stripAnsiSequences(`a${ESC}[1;`), 'a')
})

test('log tails preserve line structure while neutralizing control characters', () => {
  const input = 'line one\nline two\twith tab\r\nline three'
  const tail = logTailText(input)
  assert.equal(tail, 'line one\nline two with tab\nline three')
})

test('the tail keeps the END of long output and marks the cut honestly', () => {
  const head = `head-${'x'.repeat(LOG_TAIL_MAX_CHARS)}`
  const input = `${head}\nfinal-error-line`
  const tail = logTailText(input)
  assert.equal(tail.length, LOG_TAIL_MAX_CHARS)
  assert.equal(tail.startsWith('…'), true, 'cut tails carry the omission marker')
  assert.equal(tail.endsWith('final-error-line'), true, 'the end of the output survives')
  assert.equal(tail.includes('head-'), false, 'the head of oversized output is cut away')
  // Short output is passed through unmodified and unmarked.
  assert.equal(logTailText('complete short output'), 'complete short output')
})

test('the tail cut never splits a surrogate pair', () => {
  // Build a string whose cut boundary would land inside an astral character.
  const astro = '𐀀' // one codepoint, two UTF-16 units
  const input = `${'y'.repeat(LOG_TAIL_MAX_CHARS - 2)}${astro}zz`
  const tail = logTailText(input)
  for (let index = 0; index < tail.length; index += 1) {
    const code = tail.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = tail.charCodeAt(index + 1)
      assert.equal(
        next >= 0xdc00 && next <= 0xdfff,
        true,
        'high surrogate must be followed by its low surrogate'
      )
    }
    assert.equal(
      code >= 0xdc00 && code <= 0xdfff && (index === 0 || tail.charCodeAt(index - 1) < 0xd800),
      false,
      'low surrogate must not start the tail or appear unpaired'
    )
  }
})

test('redaction covers registered secrets even when escape sequences interleave them', () => {
  const secret = 'ghs_exactinstallationtoken0123456789'
  const redactor = new Redactor([secret])
  // Escape bytes interleaved inside the secret must not evade redaction:
  // sequences are stripped first, then the exact secret matches.
  const interleaved = `ghs_exactinstallationtoken${ESC}[0m0123456789`
  const tail = redactedLogTail(`leak: ${interleaved}`, redactor)
  assert.equal(tail.includes(secret), false)
  assert.equal(tail.includes('[redacted]'), true)
  // A plainly printed secret is redacted too.
  const plain = redactedLogTail(`token is ${secret}`, redactor)
  assert.equal(plain.includes(secret), false)
  // Output without secrets passes through.
  assert.equal(redactedLogTail('clean output', redactor), 'clean output')
})

test('build log tail metadata is never a complete log and keeps the truncation flag', () => {
  const entry = buildLogTailMetadata({
    stdoutTail: 'stdout end',
    stderrTail: 'stderr end',
    outputTruncated: true,
  })
  assert.equal(entry.complete, false)
  assert.equal(entry.outputTruncated, true)
  assert.equal(entry.stdout, 'stdout end')
  assert.equal(entry.stderr, 'stderr end')
})

test('the serialized hard cap is enforced even for multibyte-heavy tails', () => {
  // Astral characters are four UTF-8 bytes each: 1000 of them per stream
  // would serialize well beyond the cap without enforcement.
  const heavy = '𐀀'.repeat(LOG_TAIL_MAX_CHARS)
  const entry = buildLogTailMetadata({
    stdoutTail: heavy,
    stderrTail: heavy,
    outputTruncated: false,
  })
  const serialized = JSON.stringify(entry)
  assert.equal(
    Buffer.byteLength(serialized, 'utf8') <= LOG_TAIL_SERIALIZED_MAX_BYTES,
    true,
    'serialized metadata never exceeds the hard cap'
  )
  assert.equal(entry.complete, false)
  // The surviving content is still a genuine tail: the end of the input is
  // what remains after cap-driven trimming.
  assert.equal(String(entry.stdout).endsWith('𐀀'), true)
  assert.equal(String(entry.stdout).length < heavy.length, true)
})

test('the serialized cap degrades to an omission marker rather than exceeding the cap', () => {
  const entry = buildLogTailMetadata(
    { stdoutTail: '', stderrTail: '', outputTruncated: false },
    10 // smaller than the structural overhead of the object itself
  )
  assert.equal(entry.omitted, 'too-large')
  assert.equal(entry.complete, false)
  assert.equal(Buffer.byteLength(JSON.stringify(entry), 'utf8') <= 3072, true)
})

test('non-string or missing tail fields degrade to empty tails instead of fabricated content', () => {
  const entry = buildLogTailMetadata({ stdoutTail: 42, stderrTail: null })
  assert.equal(entry.stdout, '')
  assert.equal(entry.stderr, '')
  assert.equal(entry.outputTruncated, false)
})
