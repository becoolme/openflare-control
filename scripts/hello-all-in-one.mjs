#!/usr/bin/env node
// Host-side wrapper: the hello-world proof itself ships inside the plane
// image (apps/plane/src/hello.ts → dist/hello.js) so it needs nothing on
// the host beyond Docker. COMPOSE_FILE is honored for dev-override users.
//
//   node scripts/hello-all-in-one.mjs
//
// The wrapper streams the proof's output live while retaining it for
// failure classification: a failure after the cell applied the
// publication (the verification fetch through the cell ingress failed)
// gets a verification-specific hint, not the generic "is the stack up?"
// hint. See scripts/lib/hello-proof.mjs.

import { spawn } from 'node:child_process'
import { helloFailureKind, helloFailureLines } from './lib/hello-proof.mjs'

const files = (process.env.COMPOSE_FILE ?? 'docker-compose.all-in-one.yml')
  .split(':')
  .filter(Boolean)
const args = [
  'compose',
  ...files.flatMap((f) => ['-f', f]),
  'exec',
  '-T',
  'plane',
  'node',
  'dist/hello.js',
]

const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] })

// Retain a bounded tail of the proof's output for phase classification;
// the proof prints only a few lines, so this never truncates a marker.
const OUTPUT_TAIL_BYTES = 256 * 1024
let output = ''
const capture = (chunk) => {
  output = (output + chunk).slice(-OUTPUT_TAIL_BYTES)
}
child.stdout.on('data', (chunk) => {
  process.stdout.write(chunk)
  capture(chunk)
})
child.stderr.on('data', (chunk) => {
  process.stderr.write(chunk)
  capture(chunk)
})

// Forward termination signals so Ctrl-C does not orphan the exec session;
// an interrupted run is the operator's choice, so it gets no failure hint.
let interrupted = null
const forward = (signal) => () => {
  interrupted = signal
  child.kill(signal)
}
process.on('SIGINT', forward('SIGINT'))
process.on('SIGTERM', forward('SIGTERM'))

const failure = (status) => {
  for (const line of helloFailureLines(helloFailureKind({ status, output }), files)) {
    console.error(line)
  }
}

const outcome = await new Promise((resolve) => {
  child.on('error', () => resolve({ status: null }))
  child.on('close', (code) => resolve({ status: typeof code === 'number' ? code : null }))
})

if (interrupted) {
  process.exitCode = interrupted === 'SIGINT' ? 130 : 143
} else if (outcome.status !== 0) {
  failure(outcome.status)
  process.exitCode = typeof outcome.status === 'number' ? outcome.status : 1
}
