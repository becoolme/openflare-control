import { describe, expect, it } from 'vitest'
import { teamQuotaPatch, type TeamQuotaFieldSpec } from '~/utils/teamQuotas'

const FIELDS: TeamQuotaFieldSpec[] = [
  { setting: 'requestsMonth' },
  { setting: 'cpuMsMonth' },
  { setting: 'workersMax', nullable: true },
]

const stored = { requestsMonth: '1000', cpuMsMonth: '2000', workersMax: '10' }

describe('teamQuotaPatch', () => {
  it('omits unchanged fields', () => {
    expect(teamQuotaPatch({ ...stored }, stored, FIELDS)).toEqual({ quotas: {}, invalid: [] })
  })

  it('sends numbers for changed fields', () => {
    expect(teamQuotaPatch({ ...stored, requestsMonth: '42' }, stored, FIELDS)).toEqual({
      quotas: { requestsMonth: 42 },
      invalid: [],
    })
  })

  it('treats a cleared nullable field as explicit null (back to unlimited)', () => {
    expect(teamQuotaPatch({ ...stored, workersMax: '' }, stored, FIELDS)).toEqual({
      quotas: { workersMax: null },
      invalid: [],
    })
  })

  it('does not send null for a field stored already unlimited and left blank', () => {
    const unlimited = { ...stored, workersMax: '' }
    expect(teamQuotaPatch({ ...unlimited }, unlimited, FIELDS)).toEqual({
      quotas: {},
      invalid: [],
    })
  })

  it('still rejects clearing a non-nullable field', () => {
    expect(teamQuotaPatch({ ...stored, requestsMonth: '' }, stored, FIELDS)).toEqual({
      quotas: {},
      invalid: ['requestsMonth'],
    })
    expect(teamQuotaPatch({ ...stored, cpuMsMonth: '' }, stored, FIELDS).invalid).toEqual([
      'cpuMsMonth',
    ])
  })

  it('rejects non-whole numbers and a workersMax above the int4 bound', () => {
    expect(teamQuotaPatch({ ...stored, workersMax: '1.5' }, stored, FIELDS).invalid).toEqual([
      'workersMax',
    ])
    expect(teamQuotaPatch({ ...stored, workersMax: '2147483648' }, stored, FIELDS).invalid).toEqual(
      ['workersMax']
    )
    expect(teamQuotaPatch({ ...stored, workersMax: '2147483647' }, stored, FIELDS)).toEqual({
      quotas: { workersMax: 2147483647 },
      invalid: [],
    })
  })
})
