import assert from 'node:assert/strict'
export function metricField(body, field, workerId) {
  if (field.startsWith('workers[].')) {
    const row = body.workers?.find((worker) => worker.workerId === workerId)
    return field
      .slice(10)
      .split('.')
      .reduce((value, key) => value?.[key], row)
  }
  return field.split('.').reduce((value, key) => value?.[key], body)
}
export function assertMetricDelta(current, baseline, expected, label) {
  assert.ok(
    typeof current === 'number' && Number.isFinite(current),
    `${label}: missing current counter`
  )
  assert.ok(
    typeof baseline === 'number' && Number.isFinite(baseline),
    `${label}: missing baseline counter`
  )
  assert.equal(current - baseline, expected, `${label}: event delta mismatch`)
}

export function metricCounter(value, allowDecimalText = false) {
  const parsed =
    allowDecimalText && typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)
      ? Number(value)
      : value
  assert.ok(
    typeof parsed === 'number' && Number.isSafeInteger(parsed) && parsed >= 0,
    'invalid metric counter type or range'
  )
  return parsed
}
