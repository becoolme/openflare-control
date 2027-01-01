import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'

const gitRevisionPattern = /^[0-9a-fA-F]{7,40}$/
const stderrTailLength = 4_000

function appendTail(current, chunk) {
  return (current + chunk.toString('utf8')).slice(-stderrTailLength)
}

function waitForClose(child) {
  return new Promise((resolve) => {
    let error = null
    child.once('error', (childError) => {
      error = childError
    })
    child.once('close', (code, signal) => {
      resolve({ error, code, signal })
    })
  })
}

/**
 * Feed `source` to `sink` and resolve to an unexpected stream error, or null.
 *
 * GNU tar exits at the end-of-archive marker without waiting for end of file,
 * so it can close its input before git has closed the other end. That early
 * close is normal: the rest of the source is drained instead of failing (or
 * killing git with SIGPIPE). Whether the extraction worked is decided by the
 * two exit statuses.
 */
function feed(source, sink) {
  return new Promise((resolve) => {
    let error = null
    sink.on('error', (sinkError) => {
      if (sinkError.code !== 'EPIPE' && sinkError.code !== 'ECONNRESET') error ??= sinkError
    })
    sink.once('close', () => {
      source.unpipe(sink)
      source.resume()
    })
    source.once('error', (sourceError) => {
      error ??= sourceError
    })
    source.once('close', () => {
      sink.end()
      resolve(error)
    })
    source.pipe(sink)
  })
}

function processFailure(label, result) {
  if (result.error) return `${label} process error: ${result.error.message}`
  if (result.signal) return `${label} terminated by signal ${result.signal}`
  if (result.code !== 0) return `${label} exited with status ${result.code}`
  return null
}

/**
 * Extract one git revision without invoking a shell or buffering the archive
 * in memory. The revision is hex-only both as defense in depth and because
 * this replay compares immutable commit identities rather than ref names.
 */
export async function extractGitArchive(repo, revision, destination) {
  if (typeof revision !== 'string' || !gitRevisionPattern.test(revision)) {
    throw new Error('git archive extraction requires a hexadecimal commit revision')
  }
  mkdirSync(destination, { recursive: true })

  const git = spawn('git', ['archive', revision], {
    cwd: repo,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const tar = spawn('tar', ['-x', '-C', destination], {
    stdio: ['pipe', 'ignore', 'pipe'],
  })
  let gitStderr = ''
  let tarStderr = ''
  git.stderr?.on('data', (chunk) => {
    gitStderr = appendTail(gitStderr, chunk)
  })
  tar.stderr?.on('data', (chunk) => {
    tarStderr = appendTail(tarStderr, chunk)
  })

  const [pipeError, gitResult, tarResult] = await Promise.all([
    feed(git.stdout, tar.stdin),
    waitForClose(git),
    waitForClose(tar),
  ])

  const failures = []
  const gitFailure = processFailure('git archive', gitResult)
  const tarFailure = processFailure('tar extraction', tarResult)
  if (gitFailure) failures.push(gitFailure)
  if (tarFailure) failures.push(tarFailure)
  if (pipeError && !gitFailure && !tarFailure) {
    failures.push(`archive stream failed: ${pipeError.message}`)
  }
  if (failures.length === 0) return

  const details = []
  if (gitStderr) details.push(`git stderr: ${gitStderr}`)
  if (tarStderr) details.push(`tar stderr: ${tarStderr}`)
  throw new Error([`failed to extract git archive: ${failures.join('; ')}`, ...details].join('\n'))
}
