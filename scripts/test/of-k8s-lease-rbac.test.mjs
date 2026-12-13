// Regression for the cell-controller Lease RBAC audit finding: the base
// manifests must pre-create the leader Lease and grant no `create` verb
// (resourceNames cannot constrain create), and the controller ServiceAccount
// must not automount a token by default.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseAllDocuments } from 'yaml'

const docs = (path) =>
  parseAllDocuments(readFileSync(new URL(path, import.meta.url), 'utf8')).map((d) =>
    d.toJS({ maxAliasCount: -1 })
  )

const rbac = docs('../../deploy/k8s/base/rbac.yaml')
const accounts = docs('../../deploy/k8s/base/serviceaccount.yaml')

test('the of-cron-leader Lease object is pre-created in the base manifests', () => {
  const lease = rbac.find((d) => d?.kind === 'Lease' && d?.metadata?.name === 'of-cron-leader')
  assert.ok(lease, 'no Lease/of-cron-leader document in rbac.yaml')
  assert.equal(lease.metadata.namespace, 'openflare-system')
})

test('no RBAC rule grants the create verb on leases', () => {
  const roles = rbac.filter((d) => d?.kind === 'Role' || d?.kind === 'ClusterRole')
  assert.ok(roles.length > 0, 'no roles parsed')
  for (const role of roles) {
    for (const rule of role.rules ?? []) {
      const leases = (rule.resources ?? []).includes('leases')
      const creates = (rule.verbs ?? []).includes('create') || (rule.verbs ?? []).includes('*')
      assert.ok(
        !(leases && creates),
        `${role.kind}/${role.metadata?.name} grants create on leases — create cannot be resourceNames-constrained`
      )
    }
  }
})

test('the lease Role binds every remaining verb to the named object', () => {
  const role = rbac.find((d) => d?.kind === 'Role' && d?.metadata?.name === 'of-cron-lease')
  assert.ok(role, 'no Role/of-cron-lease parsed')
  for (const rule of role.rules ?? []) {
    if (!(rule.resources ?? []).includes('leases')) continue
    assert.deepEqual(
      rule.resourceNames,
      ['of-cron-leader'],
      'lease rule must be resourceNames-bound to of-cron-leader'
    )
    assert.deepEqual([...(rule.verbs ?? [])].sort(), ['get', 'update'])
  }
})

test('the cell-controller ServiceAccount does not automount a token by default', () => {
  const sa = accounts.find(
    (d) => d?.kind === 'ServiceAccount' && d?.metadata?.name === 'of-cell-controller'
  )
  assert.ok(sa, 'no ServiceAccount/of-cell-controller parsed')
  assert.equal(
    sa.automountServiceAccountToken,
    false,
    'the SA must default automountServiceAccountToken: false — the multi-replica overlay opts in at the pod spec'
  )
})
