// Failure classification for the hello-world proof host wrapper
// (scripts/hello-all-in-one.mjs). The proof inside the plane container
// (apps/plane/src/hello.ts) can fail before the deployment exists
// (stack down, plane unreachable) or after the cell applied the
// publication (the verification fetch through the cell ingress failed).
// The two phases need different operator hints: "is the stack up?" sends
// the operator debugging the wrong thing when the deploy already applied.
//
// The in-container proof signals the second phase two ways, and the
// classifier accepts either so the hint stays correct even against a
// plane image older than this wrapper:
//   - exit code HELLO_VERIFY_FAILED_EXIT_CODE (mirrors
//     apps/plane/src/helloIngress.ts — pinned by
//     scripts/test/hello-proof.test.mjs), or
//   - its output: the "verification fetch failed" line it prints before
//     exiting, or the "cell applied the publication" line after which
//     the verification fetch is the only remaining step.

export const HELLO_VERIFY_FAILED_EXIT_CODE = 2
export const HELLO_VERIFY_FAILED_MARKER = 'verification fetch failed'
export const HELLO_APPLIED_MARKER = 'cell applied the publication'

export function helloFailureKind({ status = undefined, output = undefined } = {}) {
  if (status === HELLO_VERIFY_FAILED_EXIT_CODE) return 'verify'
  if (typeof output === 'string' && output.length > 0) {
    if (output.includes(HELLO_VERIFY_FAILED_MARKER)) return 'verify'
    if (output.includes(HELLO_APPLIED_MARKER)) return 'verify'
  }
  return 'generic'
}

function composeCommand(composeFiles, ...args) {
  const files = (composeFiles ?? []).filter(Boolean)
  const base = files.length > 0 ? files : ['docker-compose.all-in-one.yml']
  return ['docker', 'compose', ...base.flatMap((f) => ['-f', f]), ...args].join(' ')
}

export function helloFailureLines(kind, composeFiles) {
  if (kind === 'verify') {
    return [
      '',
      'hello verification failed after the cell applied the publication.',
      'The deployment applied; the fetch from inside the plane container to the cell ingress failed.',
      `  plane logs:    ${composeCommand(composeFiles, 'logs', 'plane')}`,
      `  of-host logs:  ${composeCommand(composeFiles, 'logs', 'of-host')}`,
    ]
  }
  return [
    '',
    `hello failed. Is the stack up?  ${composeCommand(composeFiles, 'ps')}`,
    `plane logs:                   ${composeCommand(composeFiles, 'logs', 'plane')}`,
  ]
}
