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
  'projects.deleteBody',
  'projects.deleteEnvBody',
] as const

describe('delete confirmations state consequence and finality', () => {
  it('names the lost data and irreversibility in both locales', () => {
    expect(en['r2.deleteBody']).toBe('All objects in the bucket are lost. This cannot be undone.')
    expect(zhCN['r2.deleteBody']).toBe(
      '\u5b58\u50a8\u6876\u4e2d\u7684\u6240\u6709\u5bf9\u8c61\u90fd\u4f1a\u4e22\u5931\u3002\u6b64\u64cd\u4f5c\u65e0\u6cd5\u64a4\u9500\u3002'
    )
  })

  it('keeps the delete family consistent on finality', () => {
    for (const key of DELETE_FAMILY_KEYS) {
      expect(en[key], `en ${key}`).toMatch(/cannot be undone|permanently deletes/i)
      expect(zhCN[key], `zh-CN ${key}`).toMatch(/\u65e0\u6cd5\u64a4\u9500|\u6c38\u4e45\u5220\u9664/)
    }
  })
})
