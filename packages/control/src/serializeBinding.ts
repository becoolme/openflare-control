/** Binding → snapshot wire serialization, extracted from computeDesired so the
 * wire-shape rules for every binding type live in one reviewable module. The
 * Rust twin (`snapshot-protocol/src/compute_desired.rs`) must mirror these
 * shapes byte-for-byte; `runtimeContract.test.ts` pins the vendored limits. */
import {
  isLowerHex,
  OF_MAX_REF_LEN,
  validOfBucketName,
  validOfEmailAddress,
  validOfIdentifier,
  validOfServiceEntrypoint,
} from './ofValidation.js'
import { createHash } from 'node:crypto'
import {
  hyperdriveBindingId,
  hyperdriveCredentialRef,
  parseHyperdriveResourceId,
} from './hyperdriveCodec.js'
import { OF_PG_RESOURCE_PREFIX } from './pgBindingConstants.js'
import { WORKER_DO_CLASS_NAME_MAX_LEN } from './bindingName.js'
import { CONTAINER_PORT_NAME_RE } from './standaloneDesired.js'
import type { OfBindingRecord } from './domainTypes.js'

function invalid(detail: string): Error {
  // Publishing-time validation failures are a control-plane bug or corrupted
  // state — a generic Error surfaces as a logged 500, never a silent pass.
  return new Error(`compute.desired payload invalid: ${detail}`)
}

/** Cloudflare `services[].props` bound (Rust `MAX_SERVICE_PROPS_BYTES`).
 * The runtime validates the WHOLE cell snapshot, so a larger value here
 * would let one worker reject every tenant on the cell. Keep it equal to the
 * runtime constant; `runtimeContract.test.ts` checks the vendored limit. */
export const OF_MAX_SERVICE_PROPS_BYTES = 8 * 1024
/** Cloudflare queue-level `delivery_delay` bound (Rust
 * `MAX_QUEUE_DELIVERY_DELAY_SECS`). */
export const OF_MAX_QUEUE_DELIVERY_DELAY_SECONDS = 86_400

/** Validate one `run_worker_first` rule set, mirroring the runtime validator. */
export function validRunWorkerFirstRules(rules: readonly string[]): boolean {
  if (rules.length === 0 || rules.length > 100) return false
  const seen = new Set<string>()
  let hasNegative = false
  let hasPositive = false
  for (const rule of rules) {
    if (
      rule.length === 0 ||
      Buffer.byteLength(rule, 'utf8') > 100 ||
      ![...rule].every((ch) => {
        const code = ch.charCodeAt(0)
        return code >= 0x20 && code <= 0x7e
      })
    ) {
      return false
    }
    const body = rule.startsWith('!') ? rule.slice(1) : rule
    if (rule.startsWith('!')) hasNegative = true
    else hasPositive = true
    if (!body.startsWith('/')) return false
    if (seen.has(rule)) return false
    seen.add(rule)
  }
  return !hasNegative || hasPositive
}

/** Canonical assets base path, mirroring the runtime snapshot validator. */
export function validAssetsBasePath(value: string): boolean {
  if (value === '/') return true
  if (
    Buffer.byteLength(value, 'utf8') > 1024 ||
    !value.startsWith('/') ||
    !value.endsWith('/') ||
    /[\\?#%]/.test(value) ||
    [...value].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)
  ) {
    return false
  }
  return value
    .slice(1, -1)
    .split('/')
    .every((seg) => seg !== '' && seg !== '.' && seg !== '..')
}

/** P3c-1: DO class name — JS identifier, same rule as Rust
 * `valid_binding_name` (RV-R69 #1: <= 64, was wrongly 128). */
export function validDoClassName(name: string): boolean {
  return (
    name.length >= 1 &&
    name.length <= WORKER_DO_CLASS_NAME_MAX_LEN &&
    /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)
  )
}

/** Exported for unit tests (binding → snapshot wire record). */
export function serializeBinding(
  binding: OfBindingRecord,
  selfWorkerId: string,
  assetsRouting: 'ASSETS_FIRST' | 'WORKER_FIRST' | null,
  assetsRunWorkerFirst: readonly string[],
  assetsBasePath: string | null = null
): Record<string, unknown> {
  const { name, type, resourceId } = binding
  switch (type) {
    case 'VAR':
      if (!validOfIdentifier(resourceId, OF_MAX_REF_LEN)) throw invalid('bindings.varRef')
      return { type: 'var', name, varRef: resourceId }
    case 'SECRET':
      if (!validOfIdentifier(resourceId, OF_MAX_REF_LEN)) throw invalid('bindings.secretRef')
      return { type: 'secret', name, secretRef: resourceId }
    case 'KV':
      if (!validOfIdentifier(resourceId)) throw invalid('bindings.namespaceId')
      return {
        type: 'kv',
        name,
        namespaceId: resourceId,
        permissions: { read: binding.permissionRead, write: binding.permissionWrite },
      }
    case 'R2':
      if (!validOfBucketName(resourceId)) throw invalid('bindings.bucket')
      return {
        type: 'r2',
        name,
        bucket: resourceId,
        permissions: { read: binding.permissionRead, write: binding.permissionWrite },
      }
    case 'D1':
      // Snapshot-side validation mirrors the Rust validator
      // (compute_desired.rs: /^[a-z0-9]{26}$/) — storage identity is
      // server-minted and never client-shaped.
      if (!/^[a-z0-9]{26}$/.test(resourceId)) throw invalid('bindings.databaseId')
      if (
        binding.epoch !== undefined &&
        (!Number.isSafeInteger(binding.epoch) || binding.epoch < 1)
      ) {
        throw invalid('bindings.epoch')
      }
      if (binding.writerAddr !== undefined) {
        if (
          typeof binding.writerAddr !== 'string' ||
          binding.writerAddr.length === 0 ||
          binding.writerAddr.length > 256 ||
          binding.writerAddr.endsWith('/') ||
          /\s/.test(binding.writerAddr) ||
          !/^https?:\/\//.test(binding.writerAddr)
        ) {
          throw invalid('bindings.writerAddr')
        }
      }
      return {
        type: 'd1',
        name,
        databaseId: resourceId,
        epoch: binding.epoch ?? 1,
        ...(binding.writerAddr !== undefined ? { writerAddr: binding.writerAddr } : {}),
        ...(binding.queryInsights === true ? { queryInsights: true } : {}),
        permissions: { read: binding.permissionRead, write: binding.permissionWrite },
      }
    case 'QUEUE':
      // T37: queueId is server-minted — same 26-char namespace as
      // databaseId (compute_desired.rs validates identically).
      // `queueName` is producer-side display metadata (routing is always
      // by queueId) and Rust validates it as an IDENTIFIER
      // `[A-Za-z0-9_.:-]`. RV-R69 #2: the binding env name may contain
      // `$`, so it must never flow into this field — emit the
      // server-minted queueId (always a valid identifier).
      if (!/^[a-z0-9]{26}$/.test(resourceId)) throw invalid('bindings.queueId')
      {
        const out: Record<string, unknown> = {
          type: 'queue',
          name,
          queueId: resourceId,
          queueName: resourceId,
          permissions: { read: binding.permissionRead, write: binding.permissionWrite },
        }
        if (binding.deliveryDelaySeconds != null) {
          if (
            !Number.isInteger(binding.deliveryDelaySeconds) ||
            binding.deliveryDelaySeconds < 0 ||
            binding.deliveryDelaySeconds > OF_MAX_QUEUE_DELIVERY_DELAY_SECONDS
          ) {
            throw invalid('bindings.deliveryDelaySeconds')
          }
          // 0 is a real value (explicit "no queue default"), so emit it.
          out.deliveryDelaySeconds = binding.deliveryDelaySeconds
        }
        return out
      }
    case 'PG': {
      // P1: `ofpg:<databaseTenantId>` — slug/endpoint/token arrive via
      // render-inputs under `credentialRef`; desired carries references
      // only. New `credentialRef` field makes OLD cells fail closed
      // (deny_unknown_fields in snapshot-protocol).
      const tenantId = resourceId.startsWith(OF_PG_RESOURCE_PREFIX)
        ? resourceId.slice(OF_PG_RESOURCE_PREFIX.length)
        : ''
      if (!validOfIdentifier(tenantId)) throw invalid('bindings.databaseId')
      return {
        type: 'pg',
        name,
        databaseId: resourceId,
        credentialRef: `ofpgcred:${tenantId}`,
        permissions: { read: binding.permissionRead, write: binding.permissionWrite },
      }
    }
    case 'HYPERDRIVE': {
      // MIG-15: `ofhd:<databaseTenantId>` — credentials (incl. the TCP
      // login role) arrive via render-inputs under `credentialRef`;
      // desired carries references only. `syntheticHost` is the
      // platform-minted unresolvable name the worker-visible
      // connectionString points at — the egress layer resolves it to
      // the internal TCP target provider, so tenants can never supply
      // or select another binding's identity.
      const ref = parseHyperdriveResourceId(resourceId)
      if (!ref || !validOfIdentifier(ref.targetId)) throw invalid('bindings.databaseId')
      const bindingId = hyperdriveBindingId(ref.kind, ref.targetId, name)
      const syntheticHost = `hd${createHash('sha256').update(bindingId).digest('hex').slice(0, 24)}.hyperdrive.of.internal`
      return {
        type: 'hyperdrive',
        name,
        bindingId,
        syntheticHost,
        credentialRef: hyperdriveCredentialRef(ref.kind, ref.targetId),
        permissions: { read: binding.permissionRead, write: binding.permissionWrite },
      }
    }
    case 'RATELIMIT': {
      // MIG-16: resourceId = `<namespaceId>:<limit>:<period>` (minted by
      // the adapter from validated input) — re-parsed fail closed; the
      // Rust side re-validates the same ranges.
      const m = /^([0-9]{1,32}):([1-9][0-9]{0,6}):(10|60)$/.exec(resourceId)
      if (!m) throw invalid('bindings.ratelimit')
      const limit = Number(m[2])
      if (limit > 1_000_000) throw invalid('bindings.limit')
      return { type: 'ratelimit', name, namespaceId: m[1], limit, period: Number(m[3]) }
    }
    case 'WORKER_LOADER': {
      // Pure capability — the only identity is the binding name.
      // `resourceId` is the constant sentinel minted by the adapter;
      // anything else means a corrupted or hand-built record.
      if (resourceId !== 'loader') throw invalid('bindings.workerLoader')
      return { type: 'workerLoader', name }
    }
    case 'UNSAFE_EVAL': {
      // Pure capability like WORKER_LOADER — constant sentinel.
      if (resourceId !== 'unsafe-eval') throw invalid('bindings.unsafeEval')
      return { type: 'unsafeEval', name }
    }
    case 'ANALYTICS_ENGINE': {
      // `resourceId` IS the dataset name minted by the adapter —
      // charset-bound because it renders as a workerd service name, an
      // `--external-addr` token and a filesystem path segment.
      if (!/^[A-Za-z0-9_]{1,256}$/.test(resourceId)) throw invalid('bindings.dataset')
      return { type: 'analyticsEngine', name, dataset: resourceId }
    }
    case 'FLAGSHIP': {
      // `resourceId` IS the appId — resolved against
      // `tenants[].flagshipApps` in build() (same-tenant rule);
      // charset-bound because it renders into an innerBinding name.
      if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(resourceId)) throw invalid('bindings.flagshipApp')
      return { type: 'flagship', name, appId: resourceId }
    }
    case 'K2': {
      // K2: streamId is server-minted 32-hex — the same whitelist the
      // Rust `K2Binding::validate` enforces. Routing is always by
      // streamId; the display name never leaves the control plane.
      if (!/^[0-9a-f]{32}$/.test(resourceId)) throw invalid('bindings.streamId')
      return {
        type: 'k2',
        name,
        streamId: resourceId,
        permissions: { read: binding.permissionRead, write: binding.permissionWrite },
      }
    }
    case 'SEND_EMAIL': {
      // CF send binding — resourceId is the binding NAME itself; the
      // restriction set is signed into desired state and enforced
      // provider-side.
      const dest = binding.destinationAddress
      const allowedDest = binding.allowedDestinationAddresses ?? []
      if (dest !== undefined && allowedDest.length > 0) {
        throw invalid('bindings.destinationAddress')
      }
      const addresses = [
        ...(dest === undefined ? [] : [dest]),
        ...allowedDest,
        ...(binding.allowedSenderAddresses ?? []),
      ]
      if (addresses.some((address) => typeof address !== 'string' || !validOfEmailAddress(address)))
        throw invalid('bindings.address')
      return {
        type: 'sendEmail',
        name,
        ...(dest !== undefined ? { destinationAddress: dest } : {}),
        ...(allowedDest.length ? { allowedDestinationAddresses: [...allowedDest] } : {}),
        ...(binding.allowedSenderAddresses?.length
          ? { allowedSenderAddresses: [...binding.allowedSenderAddresses] }
          : {}),
        permissions: { read: binding.permissionRead, write: binding.permissionWrite },
      }
    }
    case 'VECTORIZE': {
      if (!/^[0-9a-z]{26}$/.test(resourceId)) throw invalid('bindings.vectorize.indexId')
      if (
        binding.indexName == null ||
        binding.indexName.length > 64 ||
        !/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(binding.indexName)
      ) {
        throw invalid('bindings.vectorize.indexName')
      }
      const dims = binding.dimensions
      if (dims == null || !Number.isInteger(dims) || dims < 1 || dims > 1536) {
        throw invalid('bindings.vectorize.dimensions')
      }
      const metric = binding.metric
      if (metric !== 'cosine' && metric !== 'euclidean' && metric !== 'dot-product') {
        throw invalid('bindings.vectorize.metric')
      }
      return {
        type: 'vectorize',
        name,
        indexId: resourceId,
        indexName: binding.indexName,
        dimensions: dims,
        metric,
        permissions: { read: binding.permissionRead, write: binding.permissionWrite },
      }
    }
    case 'SECRETS_STORE': {
      const storeId = binding.storeId
      const secretName = binding.secretName
      if (!storeId || !validOfIdentifier(storeId)) throw invalid('bindings.storeId')
      if (!secretName || !validOfIdentifier(secretName)) throw invalid('bindings.secretName')
      const secretRef = `secrets-store:${storeId}:${secretName}`
      if (!validOfIdentifier(secretRef, OF_MAX_REF_LEN)) throw invalid('bindings.secretRef')
      return { type: 'secretsStore', name, storeId, secretName, secretRef }
    }
    case 'MTLS_CERTIFICATE': {
      // mTLS client certificate (CF `mtls_certificates` bindings): the
      // signed document carries only the server-minted certificate id plus
      // the rotation fence — chain and private key travel the render-inputs
      // credential channel and never enter desired state. `resourceId` is
      // the certificate id; `certificateRevision` is injected from the
      // certificate row at publication time (same shape as the D1 writer
      // epoch), so a rotation changes the signed bytes and republishes
      // every Worker that uses it. The id whitelist mirrors the Rust
      // `mtls_binding::validate` exactly.
      if (!/^[a-z0-9]{26}$/.test(resourceId)) throw invalid('bindings.certificateId')
      if (
        binding.certificateRevision !== undefined &&
        (!Number.isSafeInteger(binding.certificateRevision) || binding.certificateRevision < 1)
      ) {
        throw invalid('bindings.certificateRevision')
      }
      return {
        type: 'mtlsCertificate',
        name,
        certificateId: resourceId,
        certificateRevision: binding.certificateRevision ?? 1,
        permissions: { read: binding.permissionRead, write: binding.permissionWrite },
      }
    }
    case 'IMAGES':
      // CF Images: pure capability — the transform engine lives in the
      // facade-images system worker, so the wire carries name only.
      return { type: 'images', name }
    case 'BROWSER':
      // CF Browser Rendering: pure capability — sessions are
      // tenant-scoped via the signed props on the facade-browser
      // service binding, so the wire carries name only. `resourceId`
      // is the constant sentinel minted by the adapter; anything else
      // means a corrupted or hand-built record.
      if (resourceId !== 'browser') throw invalid('bindings.browser')
      return { type: 'browser', name }
    case 'AI': {
      // CF Workers AI: pure capability — the upstream inference
      // provider and its credentials are operator-level cell
      // configuration, so the wire carries name + grant only.
      // `resourceId` is the constant sentinel minted by the adapter;
      // anything else means a corrupted or hand-built record.
      if (resourceId !== 'ai') throw invalid('bindings.ai')
      return {
        type: 'ai',
        name,
        permissions: { read: binding.permissionRead, write: binding.permissionWrite },
      }
    }
    case 'CONTAINER_SERVICE': {
      // Same-tenant / same-network resolution is checked in build() where
      // the tenant's serving containers are known.
      if (!validOfIdentifier(resourceId)) throw invalid('bindings.containerId')
      if (binding.portName !== undefined && !CONTAINER_PORT_NAME_RE.test(binding.portName)) {
        throw invalid('bindings.portName')
      }
      return {
        type: 'containerService',
        name,
        containerId: resourceId,
        ...(binding.portName !== undefined ? { portName: binding.portName } : {}),
      }
    }
    case 'SERVICE': {
      // Target membership in the same tenant is checked in build() where the
      // tenant worker set is known. Optional fields are emitted only when set,
      // so default-export bindings keep their exact signed bytes.
      const out: Record<string, unknown> = { type: 'service', name, workerId: resourceId }
      if (binding.entrypoint != null) {
        if (!validOfServiceEntrypoint(binding.entrypoint)) throw invalid('bindings.entrypoint')
        out.entrypoint = binding.entrypoint
      }
      if (binding.props != null) {
        // Canonical JSON text — re-validated at this trust boundary so a
        // corrupted row can never sign a non-object `ctx.props`.
        if (Buffer.byteLength(binding.props) > OF_MAX_SERVICE_PROPS_BYTES) {
          throw invalid('bindings.props')
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(binding.props)
        } catch {
          throw invalid('bindings.props')
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw invalid('bindings.props')
        }
        out.props = parsed
      }
      return out
    }
    case 'DO': {
      // P3c-1: resourceId encodes `<declaringWorkerId>:<className>` —
      // minted + ownership-checked at deploy; re-parse fail-closed.
      const sep = resourceId.lastIndexOf(':')
      const declaringId = sep === -1 ? '' : resourceId.slice(0, sep)
      const className = sep === -1 ? '' : resourceId.slice(sep + 1)
      if (!validOfIdentifier(declaringId) || !validDoClassName(className)) {
        throw invalid('bindings.durableObject')
      }
      const out: Record<string, unknown> = { type: 'durableObject', name, className }
      // `serviceWorkerId` names the DECLARING worker — omitted for
      // self-bindings (workerd default: the class lives in this
      // worker) so same-worker snapshots stay minimal.
      if (declaringId !== selfWorkerId) out.serviceWorkerId = declaringId
      return out
    }
    case 'ASSETS': {
      if (!isLowerHex(resourceId)) throw invalid('bindings.manifestDigest')
      const out: Record<string, unknown> = {
        type: 'assets',
        name,
        manifestDigest: resourceId,
        permissions: { read: binding.permissionRead, write: binding.permissionWrite },
      }
      // T31c: the routing mode is VERSION-scoped — emit it on the assets
      // binding so the cell can wire `router-<workerId>` only for
      // opted-in deployments. Absent fields = legacy worker-first.
      if (assetsBasePath !== null && !validAssetsBasePath(assetsBasePath))
        throw invalid('assetsBasePath')
      if ((assetsBasePath ?? '/') !== '/') out.basePath = assetsBasePath
      if (
        assetsRunWorkerFirst.length > 0 &&
        (assetsRouting !== 'ASSETS_FIRST' || !validRunWorkerFirstRules(assetsRunWorkerFirst))
      ) {
        throw invalid('assetsRunWorkerFirst')
      }
      if (assetsRouting === 'ASSETS_FIRST' || assetsRouting === 'WORKER_FIRST') {
        out.assetsFirst = true
        if (assetsRouting === 'WORKER_FIRST') {
          out.runWorkerFirst = true
        } else if (assetsRunWorkerFirst.length > 0) {
          out.runWorkerFirst = [...assetsRunWorkerFirst]
        }
      }
      return out
    }
    default:
      throw invalid('bindings.type')
  }
}
