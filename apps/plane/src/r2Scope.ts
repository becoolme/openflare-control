/**
 * R2 data-op scope accepted by the cell runtime. Keep this in lockstep with
 * `valid_purge_tenant` and `valid_r2_data_id` in the runtime: the cell rejects
 * any other identity as `invalid bucket scope`, and an op the plane cannot
 * address must fail here instead of becoming a dead row on the cell channel.
 */
const R2_TENANT = /^[A-Za-z0-9_-]{1,191}$/
const R2_PHYSICAL_BUCKET = /^of-[A-Za-z0-9_-]{1,125}$/
const R2_MOUNT = /^ofp-[0-9a-fA-F]{26}$/
const R2_MOUNT_PROBE = /^ofp_probe_[0-9a-fA-F]{26}$/

export function isR2BucketDataId(bucketId: string): boolean {
  return (
    R2_PHYSICAL_BUCKET.test(bucketId) || R2_MOUNT.test(bucketId) || R2_MOUNT_PROBE.test(bucketId)
  )
}

export function isR2DataScope(tenantId: string, bucketId: string): boolean {
  return R2_TENANT.test(tenantId) && isR2BucketDataId(bucketId)
}
