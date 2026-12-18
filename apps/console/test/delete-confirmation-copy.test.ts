import { describe, expect, it } from 'vitest'
import { en } from '~/locales/en'
import { zhCN } from '~/locales/zh-CN'

const DELETE_FAMILY_KEYS = [
  'workers.deleteBody',
  'worker.deleteBody',
  'd1.deleteBody',
  'kv.deleteBody',
  'kvDetail.deleteSelected.body',
  'kvDetail.deleteNamespace.body',
  'kvDetail.deleteKey.body',
  'r2.deleteBody',
  'r2Objects.deleteBucketBody',
  'r2Objects.delete.permanentHint',
  'r2Objects.delete.permanentHintOne',
  'queues.deleteBody',
  'queueDetail.deleteBody',
  'workflows.deleteBody',
  'notifications.deleteConfirm',
] as const

describe('delete confirmations state consequence and finality', () => {
  it('names the lost data and irreversibility in both locales', () => {
    expect(en['r2.deleteBody']).toBe('All objects in the bucket are lost. This cannot be undone.')
    expect(zhCN['r2.deleteBody']).toBe('存储桶中的所有对象都会丢失。此操作无法撤销。')
  })

  it('keeps the delete family consistent on finality', () => {
    for (const key of DELETE_FAMILY_KEYS) {
      expect(en[key], `en ${key}`).toMatch(/cannot be undone|permanently deletes/i)
      expect(zhCN[key], `zh-CN ${key}`).toMatch(/无法撤销|永久删除/)
    }
  })
})
