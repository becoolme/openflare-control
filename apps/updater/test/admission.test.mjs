import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluateTargetAdmission } from '../lib/admission.mjs'

const TRAIN_IMAGES = [
  'openflare-plane',
  'openflare-console',
  'openflare-host',
  'openflare-provider',
  'openflare-sql',
  'openflare-cell-controller',
  'openflare-updater',
  'openflare-git-runner',
  'openflare-git-builder',
]

function tagsByImage(tags, { omit = null } = {}) {
  return Object.fromEntries(
    TRAIN_IMAGES.map((image) => [
      image,
      image === omit ? tags.filter((tag) => tag !== 'v0.8.0') : tags,
    ])
  )
}

const interruptedJob = {
  id: 'job-interrupted',
  status: 'INTERRUPTED',
  targetVersion: 'v0.8.0',
  interruptionAcknowledgedAt: new Date().toISOString(),
}

test('a normal newer newest-complete target is admitted', () => {
  const admission = evaluateTargetAdmission({
    target: 'v0.9.0',
    currentVersion: 'v0.8.0',
    latestJob: null,
    latestVersion: 'v0.9.0',
    tagsByImage: tagsByImage(['v0.8.0', 'v0.9.0']),
  })
  assert.deepEqual(admission, { allowed: true, recovery: false })
})

test('a newer target that is not the newest complete train is refused', () => {
  const admission = evaluateTargetAdmission({
    target: 'v0.8.0',
    currentVersion: 'v0.7.4',
    latestJob: null,
    latestVersion: 'v0.9.0',
    tagsByImage: tagsByImage(['v0.8.0', 'v0.9.0']),
  })
  assert.equal(admission.allowed, false)
  assert.equal(admission.code, 'TARGET_NOT_COMPLETE_RELEASE')
})

test('same-target retry without stranded evidence stays TARGET_NOT_NEWER', () => {
  for (const latestJob of [
    null,
    { id: 'x', status: 'SUCCEEDED', targetVersion: 'v0.8.0' },
    { id: 'x', status: 'INTERRUPTED', targetVersion: 'v0.9.0' },
  ]) {
    const admission = evaluateTargetAdmission({
      target: 'v0.8.0',
      currentVersion: 'v0.8.0',
      latestJob,
      latestVersion: 'v0.9.0',
      tagsByImage: tagsByImage(['v0.8.0', 'v0.9.0']),
    })
    assert.equal(admission.allowed, false)
    assert.equal(admission.code, 'TARGET_NOT_NEWER')
  }
})

test('the recovery resume: interrupted same-target retry is admitted even though not newer', () => {
  const admission = evaluateTargetAdmission({
    target: 'v0.8.0',
    currentVersion: 'v0.8.0',
    latestJob: interruptedJob,
    latestVersion: 'v0.9.0',
    tagsByImage: tagsByImage(['v0.8.0', 'v0.9.0']),
  })
  assert.deepEqual(admission, { allowed: true, recovery: true })
})

test('the recovery resume also applies when the newest non-converged job FAILED', () => {
  // A retry that fails before the env is re-pinned backward leaves the same
  // stranded pin; refusing a further retry would strand the install forever.
  const admission = evaluateTargetAdmission({
    target: 'v0.8.0',
    currentVersion: 'v0.8.0',
    latestJob: { id: 'job-failed', status: 'FAILED', targetVersion: 'v0.8.0' },
    latestVersion: 'v0.9.0',
    tagsByImage: tagsByImage(['v0.8.0', 'v0.9.0']),
  })
  assert.deepEqual(admission, { allowed: true, recovery: true })
})

test('the recovery resume still honors the complete-release-train validation', () => {
  const admission = evaluateTargetAdmission({
    target: 'v0.8.0',
    currentVersion: 'v0.8.0',
    latestJob: interruptedJob,
    latestVersion: 'v0.9.0',
    tagsByImage: tagsByImage(['v0.8.0', 'v0.9.0'], { omit: 'openflare-sql' }),
  })
  assert.equal(admission.allowed, false)
  assert.equal(admission.code, 'TARGET_NOT_COMPLETE_RELEASE')
  assert.match(admission.message, /manually/)
})

test('stranded evidence blocks a different newer target with precise typed guidance', () => {
  const admission = evaluateTargetAdmission({
    target: 'v0.9.0',
    currentVersion: 'v0.8.0',
    latestJob: interruptedJob,
    latestVersion: 'v0.9.0',
    tagsByImage: tagsByImage(['v0.8.0', 'v0.9.0']),
  })
  assert.equal(admission.allowed, false)
  assert.equal(admission.code, 'DESIRED_OBSERVED_VERSION_MISMATCH')
  assert.match(admission.message, /job-interrupted/)
  assert.match(admission.message, /never converged/)
  assert.match(admission.message, /retry target v0\.8\.0 itself/)
})

test('stranded evidence does not fire when the job target differs from the pin', () => {
  // Healthy deployment shape: a job that failed pre-checkout or whose
  // rollback re-pinned backward — pin v0.7.4, failed job target v0.8.0.
  const admission = evaluateTargetAdmission({
    target: 'v0.9.0',
    currentVersion: 'v0.7.4',
    latestJob: { id: 'job-failed', status: 'FAILED', targetVersion: 'v0.8.0' },
    latestVersion: 'v0.9.0',
    tagsByImage: tagsByImage(['v0.8.0', 'v0.9.0']),
  })
  assert.deepEqual(admission, { allowed: true, recovery: false })
})

test('downgrades are never admitted, not even as recovery', () => {
  const admission = evaluateTargetAdmission({
    target: 'v0.7.4',
    currentVersion: 'v0.8.0',
    latestJob: interruptedJob,
    latestVersion: 'v0.9.0',
    tagsByImage: tagsByImage(['v0.7.4', 'v0.8.0', 'v0.9.0']),
  })
  assert.equal(admission.allowed, false)
  assert.equal(admission.code, 'TARGET_NOT_NEWER')
})

test('rc upgrades are admitted within the rc track with numeric rc ordering', () => {
  const result = evaluateTargetAdmission({
    target: 'v0.9.0-rc.10',
    currentVersion: 'v0.9.0-rc.9',
    latestJob: null,
    latestVersion: 'v0.9.0-rc.10',
    tagsByImage: tagsByImage(['v0.9.0-rc.9', 'v0.9.0-rc.10']),
  })
  assert.deepEqual(result, { allowed: true, recovery: false })
})

test('stable/rc mixed transitions are refused in both directions', () => {
  for (const [currentVersion, target] of [
    ['v0.8.0', 'v0.9.0-rc.1'],
    ['v0.9.0-rc.1', 'v0.9.0'],
  ]) {
    const result = evaluateTargetAdmission({
      target,
      currentVersion,
      latestJob: null,
      latestVersion: target,
      tagsByImage: tagsByImage([target]),
    })
    assert.equal(result.allowed, false)
    assert.equal(result.code, 'TARGET_CHANNEL_MISMATCH')
    assert.match(result.message, /never mixed/)
  }
})
