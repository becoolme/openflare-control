import test from 'node:test'
import assert from 'node:assert/strict'
import { gitBuildResourceFilters, sweepStaleGitBuildResources } from '../lib/staleDockerSweep.mjs'

test('startup sweep filters containers networks and volumes to the owning runner', async () => {
  /** @type {{ command: string, args: readonly string[] }[]} */
  const calls = []
  /** @param {string} [stdout] */
  const result = (stdout = '') => ({
    code: 0,
    signal: null,
    stdout,
    stderr: '',
    timedOut: false,
    aborted: false,
    outputTruncated: false,
  })
  const processRunner = {
    /** @param {string} command @param {readonly string[]} args */
    async run(command, args) {
      calls.push({ command, args })
      if (args[0] === 'ps') return result('container-1\ncontainer-2\n')
      if (args[0] === 'network' && args[1] === 'ls') return result('network-1\n')
      if (args[0] === 'volume' && args[1] === 'ls') return result('volume-1\n')
      return result()
    },
  }

  await sweepStaleGitBuildResources({
    processRunner,
    dockerBinary: 'docker',
    runnerId: 'runner-one',
  })

  const filters = gitBuildResourceFilters('runner-one')
  assert.deepEqual(filters, [
    '--filter',
    'label=openflare.component=git-build',
    '--filter',
    'label=openflare.runner=runner-one',
  ])
  assert.deepEqual(calls[0]?.args, ['ps', '-aq', ...filters])
  assert.deepEqual(calls[3]?.args, ['network', 'ls', '-q', ...filters])
  assert.deepEqual(calls[5]?.args, ['volume', 'ls', '-q', ...filters])
  assert.deepEqual(
    calls.slice(1, 3).map((call) => call.args),
    [
      ['rm', '--force', 'container-1'],
      ['rm', '--force', 'container-2'],
    ]
  )
  assert.deepEqual(calls[4]?.args, ['network', 'rm', 'network-1'])
  assert.deepEqual(calls[6]?.args, ['volume', 'rm', '--force', 'volume-1'])
})

test('startup sweep rejects a malformed runner identity instead of broadening the filter', () => {
  assert.throws(() => gitBuildResourceFilters('not a runner'), /runner id is invalid/)
})
