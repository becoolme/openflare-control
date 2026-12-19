#!/usr/bin/env node
/**
 * Renders a kustomize overlay and fails if any placeholder or unsafe
 * posture survives — the gate ops run before `kubectl apply`.
 *
 * Usage: node scripts/of-k8s-check.mjs [--help] [--template] [overlay-dir]
 * Requires `kubectl kustomize` (or `kustomize build`).
 *
 * RV-R83 image rules (every container AND initContainer `image:`):
 *   - deployable overlay (default): each image must end in
 *     `@sha256:<64 lowercase hex>`; any REPLACE_ME / OF_IMAGE_TAG /
 *     `:latest` survivor fails. `newTag: <sha>` renders `name:<sha>` and
 *     is therefore rejected — tags are mutable, digests are not.
 *   - template overlay (`--template`, e.g. overlays/internal-test and
 *     overlays/example, which carry placeholders for operators): must
 *     STILL contain at least one REPLACE_ME, and each image must be
 *     `@sha256:` + (64 hex | the literal REPLACE_ME_DIGEST). A tag-only
 *     image fails even in a template.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { posix as posixPath, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// RV-R67: the YAML parser is the server workspace's pinned `yaml` dep
// (the repo root has no node_modules/yaml). Failing to load it throws —
// the gate never silently degrades to text matching.
const repoRequire = createRequire(new URL('../package.json', import.meta.url))
const { parseAllDocuments } = repoRequire('yaml')
const { parse: parseToml } = repoRequire('smol-toml')

export const USAGE = `Usage: node scripts/of-k8s-check.mjs [--help] [--template] [overlay-dir]

Renders a kustomize overlay (default: server/tools/workers-runtime/
deploy/k8s/overlays/internal-test) and fails if any REPLACE_ME
placeholder, floating :latest tag, non-digest image reference
(must be name@sha256:<64 hex>), plaintext credential, or internal
port reference survives. --template validates a placeholder-carrying
template overlay instead: placeholders must remain, image digests may
be the REPLACE_ME_DIGEST literal, tags are still rejected.
Requires 'kubectl kustomize' or 'kustomize' on PATH.`

const DEFAULT_OVERLAY = 'deploy/k8s/overlays/example'
/** @type {import('node:child_process').ExecFileSyncOptionsWithStringEncoding} */
const EXEC_OPTS = { encoding: 'utf8', timeout: 30_000 }

/// Render the overlay. Falls back from `kubectl kustomize` to
/// `kustomize build` ONLY when kubectl itself is missing (ENOENT) —
/// a render failure in kubectl is reported, not masked by the fallback.
/// Throws Error('tool-missing') when neither binary exists, or an
/// Error carrying the renderer's stderr first line otherwise.
export function renderOverlay(dir, exec = execFileSync) {
  try {
    return exec('kubectl', ['kustomize', dir], EXEC_OPTS)
  } catch (e) {
    if (e?.code !== 'ENOENT') throw renderError(e)
    try {
      return exec('kustomize', ['build', dir], EXEC_OPTS)
    } catch (e2) {
      if (e2?.code === 'ENOENT') {
        throw new Error(
          'tool-missing: needs `kubectl` (for `kubectl kustomize`) or the `kustomize` binary on PATH',
          { cause: e2 }
        )
      }
      throw renderError(e2)
    }
  }
}

function renderError(e) {
  const detail = String(e?.stderr ?? e?.message ?? 'render failed')
    .split('\n')
    .find((l) => l.trim())
  const err = new Error(`kustomize render failed: ${detail ?? 'unknown error'}`)
  err.cause = undefined
  return err
}

const IMAGE_LINE = /^\s*(?:-\s+)?image:\s*["']?([^"'\s#]+)/gm
const DIGEST_REF = /@sha256:[0-9a-f]{64}$/
const TEMPLATE_DIGEST_REF = /@sha256:(?:[0-9a-f]{64}|REPLACE_ME_DIGEST)$/

const docsOf = (rendered) => rendered.split(/^---\s*$/m)
const docKind = (d) => /^kind:\s*(\S+)/m.exec(d)?.[1]
const docName = (d) =>
  /^metadata:\s*\n(?:[ ]{2}\S.*\n)*?[ ]{2}name:\s*["']?([^"'\s]+)/m.exec(d)?.[1] ?? '?'

/// `Kind/name[key]: TOKEN` for each REPLACE_ME_* token. For a ConfigMap
/// the data key (e.g. `of-host.toml`) is the block header the line sits
/// under. Only the token NAME is printed, never surrounding values.
export function placeholderLocations(rendered) {
  const out = []
  for (const d of docsOf(rendered)) {
    const kind = docKind(d)
    if (!kind) continue
    let key = ''
    const seen = new Set()
    for (const line of d.split('\n')) {
      const k = /^ {2}([^\s:#][^:]*):\s*(?:[|>][-+]?)?\s*$/.exec(line)
      if (k) key = k[1]
      for (const m of line.matchAll(/REPLACE_ME[A-Z0-9_]*/g)) {
        const loc = `${kind}/${docName(d)}${kind === 'ConfigMap' && key ? `[${key}]` : ''}: ${m[0]}`
        if (!seen.has(loc)) {
          seen.add(loc)
          out.push(loc)
        }
      }
    }
  }
  return out
}

/// RV-R67: every Ingress backend must RESOLVE (through its rendered
/// Service) to the Service port named `ingress`, port 8080, targetPort
/// `ingress`/8080. Checked on parsed YAML, so `port: {number: 9091}`,
/// a Service whose `ingress` port was repointed, or a backend whose
/// Service is not rendered all fail (names alone proved nothing).
export function ingressBackendFailures(rendered) {
  const out = []
  const parsed = []
  for (const d of docsOf(rendered)) {
    const kind = docKind(d)
    if (kind !== 'Ingress' && kind !== 'Service') continue
    const doc = parseAllDocuments(d)[0]
    if (!doc || doc.errors.length) {
      out.push(`${kind}/${docName(d)}: unparseable YAML — cannot verify ingress backend`)
      continue
    }
    const obj = doc.toJS() ?? {}
    parsed.push({ kind, name: obj.metadata?.name ?? docName(d), obj })
  }
  const services = new Map(
    parsed.filter((p) => p.kind === 'Service').map((p) => [p.name, p.obj.spec?.ports ?? []])
  )
  for (const ing of parsed.filter((p) => p.kind === 'Ingress')) {
    const backends = []
    const spec = ing.obj.spec ?? {}
    if (spec.defaultBackend) backends.push(spec.defaultBackend)
    for (const r of spec.rules ?? []) {
      for (const p of r?.http?.paths ?? []) backends.push(p?.backend ?? {})
    }
    for (const b of backends) {
      const tag = `Ingress/${ing.name} backend`
      const svc = b.service
      if (!svc?.name) {
        out.push(`${tag} has no service (resource backends are not allowed)`)
        continue
      }
      const ports = services.get(svc.name)
      if (!ports) {
        out.push(`${tag} references Service ${svc.name} which is not in the render`)
        continue
      }
      const want = svc.port ?? {}
      const hit = ports.find((p) =>
        want.name !== undefined
          ? p.name === want.name
          : want.number !== undefined && p.port === want.number
      )
      if (!hit) {
        out.push(`${tag} port ${want.name ?? want.number} does not exist on Service ${svc.name}`)
      } else if (
        hit.name !== 'ingress' ||
        hit.port !== 8080 ||
        !['ingress', 8080].includes(hit.targetPort)
      ) {
        out.push(
          `${tag} must resolve to Service ${svc.name} port ingress/8080 -> targetPort ingress (got ${hit.name}/${hit.port} -> ${hit.targetPort})`
        )
      }
    }
  }
  return out
}

/// Tenant ingress must be a wildcard host with TLS (RV-R199).
function ingressTlsFailures(rendered) {
  const failures = []
  for (const d of docsOf(rendered)) {
    if (docKind(d) !== 'Ingress') continue
    const hosts = [...d.matchAll(/^\s*-?\s*host:\s*["']?([^"'\s]+)/gm)].map((m) => m[1])
    if (!hosts.length || hosts.some((h) => !h.startsWith('*.'))) {
      failures.push('Ingress host must be a wildcard `*.<routeBaseDomain>`')
    }
    // RV-R199 review: secretName and tls hosts must live INSIDE the
    // top-level `spec.tls` block (a secretName elsewhere must not
    // satisfy the check). Block = lines after `  tls:` until the next
    // indent-2 mapping key (list items `  - ` stay inside).
    const lines = d.split('\n')
    const start = lines.findIndex((l) => /^ {2}tls:\s*$/.test(l))
    const block = []
    if (start >= 0) {
      for (const l of lines.slice(start + 1)) {
        if (/^ {0,2}[^\s-]/.test(l)) break
        block.push(l)
      }
    }
    if (!block.some((l) => /^\s*(?:-\s+)?secretName:\s*["']?[^"'\s]+/.test(l))) {
      failures.push('Ingress has no tls with secretName (wildcard certificate Secret)')
    } else {
      const tlsHosts = block
        .map((l) => /^\s*-\s+["']?([^"'\s#:]+\.[^"'\s#:]+)["']?\s*$/.exec(l)?.[1])
        .filter(Boolean)
      if (tlsHosts.some((h) => !h.startsWith('*.'))) {
        failures.push('Ingress tls hosts must be wildcard `*.<routeBaseDomain>`')
      }
    }
  }
  return failures
}

/// NetworkPolicy attachment: a policy only protects the of-host pod
/// when it lives in the pod's namespace, its spec.podSelector matches
/// the pod template labels, and its policyTypes cover the checked
/// direction. Finding a policy by metadata.name (or by one optional
/// matchLabel) proves none of that: an overlay can retarget the
/// podSelector to a label no pod carries, drop Ingress/Egress from
/// policyTypes, or move the policy to another namespace, and the
/// named policy then attaches to nothing while its rules still look
/// valid on paper. Every check below that relies on a named policy
/// therefore verifies attachment first, fail closed. When no of-host
/// Deployment renders (a policy-only fragment), attachment is judged
/// against the shipped pod template's defining label.
const HOST_POD_LABELS = { 'app.kubernetes.io/name': 'of-host' }

function hostPodContext(docs) {
  const dep = docs.find((d) => d.kind === 'Deployment' && d.metadata?.name === 'of-host')
  const labels = dep?.spec?.template?.metadata?.labels
  return {
    dep,
    labels:
      labels && typeof labels === 'object' && Object.keys(labels).length > 0
        ? labels
        : HOST_POD_LABELS,
    namespace: dep?.metadata?.namespace ?? 'openflare-system',
    // A rendered Deployment in a namespace makes the policy namespace
    // explicit: a NetworkPolicy with no (or a different) namespace is
    // applied elsewhere and selects nothing in the pod's namespace.
    requireNamespace: dep?.metadata?.namespace !== undefined,
  }
}

/// LabelSelector semantics against a label set: every matchLabel must
/// be present with that value, and every matchExpression must hold.
/// An empty selector ({}/no fields) matches everything; a missing or
/// malformed selector matches nothing (fail closed).
function labelSelectorMatches(selector, labels) {
  if (!selector || typeof selector !== 'object' || Array.isArray(selector)) return false
  const matchLabels = selector.matchLabels ?? {}
  if (!matchLabels || typeof matchLabels !== 'object' || Array.isArray(matchLabels)) return false
  for (const [k, v] of Object.entries(matchLabels)) {
    if (labels[k] === undefined || String(labels[k]) !== String(v)) return false
  }
  const exprs = selector.matchExpressions ?? []
  if (!Array.isArray(exprs)) return false
  for (const e of exprs) {
    if (!e || typeof e.key !== 'string') return false
    const present = Object.hasOwn(labels, e.key)
    const values = (Array.isArray(e.values) ? e.values : []).map(String)
    if (e.operator === 'In') {
      if (!present || !values.includes(String(labels[e.key]))) return false
    } else if (e.operator === 'NotIn') {
      if (present && values.includes(String(labels[e.key]))) return false
    } else if (e.operator === 'Exists') {
      if (!present) return false
    } else if (e.operator === 'DoesNotExist') {
      if (present) return false
    } else {
      return false
    }
  }
  return true
}

function selectedPodPortResolution(np, docs) {
  const resolution = { ports: new Map(), selectsWorkload: false }
  const add = (name, port) => {
    if (!resolution.ports.has(name)) resolution.ports.set(name, new Set())
    resolution.ports.get(name).add(port)
  }
  const namespace = String(np.metadata?.namespace ?? 'default')
  for (const d of docs) {
    let template
    if (d.kind === 'Pod') {
      template = { metadata: d.metadata, spec: d.spec }
    } else if (d.kind === 'CronJob') {
      template = d.spec?.jobTemplate?.spec?.template
    } else if (
      [
        'Deployment',
        'StatefulSet',
        'DaemonSet',
        'ReplicaSet',
        'ReplicationController',
        'Job',
      ].includes(d.kind)
    ) {
      template = d.spec?.template
    } else {
      continue
    }
    const workloadNamespace = d.metadata?.namespace
    if (
      workloadNamespace !== undefined &&
      np.metadata?.namespace !== undefined &&
      String(workloadNamespace) !== namespace
    ) {
      continue
    }
    if (!labelSelectorMatches(np.spec?.podSelector ?? {}, template?.metadata?.labels ?? {}))
      continue
    resolution.selectsWorkload = true
    const spec = template?.spec ?? {}
    for (const c of [...(spec.initContainers ?? []), ...(spec.containers ?? [])]) {
      for (const p of c?.ports ?? []) {
        if (p?.name === undefined || p?.name === null) continue
        const port = Number(p.containerPort)
        if (Number.isInteger(port)) add(String(p.name), port)
      }
    }
  }
  return resolution
}

function networkPolicyPortCoverage(spec, target, portResolution) {
  const raw = spec?.port
  if (raw === undefined || raw === null) return 'yes'
  if (typeof raw === 'number' || (typeof raw === 'string' && /^\d+$/.test(raw.trim()))) {
    const start = Number(raw)
    const end = spec?.endPort === undefined || spec?.endPort === null ? start : Number(spec.endPort)
    return Number.isFinite(start) && Number.isFinite(end) && start <= target && target <= end
      ? 'yes'
      : 'no'
  }
  if (typeof raw !== 'string') return 'no'
  const resolved = portResolution.ports.get(raw)
  if (resolved) return resolved.has(target) ? 'yes' : 'no'
  return portResolution.selectsWorkload ? 'no' : 'unknown'
}

function networkPolicyRulePortCoverage(rule, target, portResolution) {
  if (!Array.isArray(rule?.ports) || rule.ports.length === 0) return 'yes'
  let unknown = false
  for (const p of rule.ports) {
    const coverage = networkPolicyPortCoverage(p, target, portResolution)
    if (coverage === 'yes') return 'yes'
    if (coverage === 'unknown') unknown = true
  }
  return unknown ? 'unknown' : 'no'
}

function networkPolicyRuleMayCoverPort(rule, target, portResolution) {
  return networkPolicyRulePortCoverage(rule, target, portResolution) !== 'no'
}

function networkPolicyRuleCertainlyCoversPort(rule, target, portResolution) {
  return networkPolicyRulePortCoverage(rule, target, portResolution) === 'yes'
}

/// True only for a structurally empty podSelector — the one form that
/// selects every pod in the namespace.
function selectorSelectsAllPods(selector) {
  if (!selector || typeof selector !== 'object' || Array.isArray(selector)) return false
  const matchLabels = selector.matchLabels ?? {}
  const exprs = selector.matchExpressions ?? []
  return (
    matchLabels !== null &&
    typeof matchLabels === 'object' &&
    !Array.isArray(matchLabels) &&
    Object.keys(matchLabels).length === 0 &&
    Array.isArray(exprs) &&
    exprs.length === 0
  )
}

/// policyTypes with apiserver defaulting applied: when the field is
/// absent the API server sets Ingress always, plus Egress when the
/// policy carries egress rules. An explicit list is taken as-is, so
/// `policyTypes: ['Ingress']` on a policy with egress rules means
/// those rules attach to nothing.
function effectivePolicyTypes(np) {
  const types = np.spec?.policyTypes
  if (Array.isArray(types)) return types.map(String)
  if (types !== undefined) return []
  return Array.isArray(np.spec?.egress) && np.spec.egress.length > 0
    ? ['Ingress', 'Egress']
    : ['Ingress']
}

function namespaceAttachFailure(np, ctx) {
  const name = np.metadata?.name ?? '?'
  const ns = np.metadata?.namespace
  if (ns === undefined) {
    return ctx.requireNamespace
      ? `NetworkPolicy ${name} has no namespace (expected ${ctx.namespace}) — it cannot select of-host pods in ${ctx.namespace} (policy is not attached to the of-host pod)`
      : null
  }
  if (String(ns) !== String(ctx.namespace)) {
    return `NetworkPolicy ${name} is in namespace ${ns}, not ${ctx.namespace} — it cannot select of-host pods in ${ctx.namespace} (policy is not attached to the of-host pod)`
  }
  return null
}

/// Attachment failures for one policy against the of-host pod:
/// namespace, podSelector, and (when `direction` is given) coverage
/// of that direction in the effective policyTypes.
function attachmentFailuresFor(np, ctx, direction) {
  const out = []
  const name = np.metadata?.name ?? '?'
  const nsFailure = namespaceAttachFailure(np, ctx)
  if (nsFailure) out.push(nsFailure)
  if (!labelSelectorMatches(np.spec?.podSelector, ctx.labels)) {
    out.push(
      `NetworkPolicy ${name} podSelector ${JSON.stringify(np.spec?.podSelector ?? null)} does not select the of-host pod (pod template labels ${JSON.stringify(ctx.labels)}) — the policy is not attached to the of-host pod`
    )
  }
  if (direction && !effectivePolicyTypes(np).includes(direction)) {
    out.push(
      `NetworkPolicy ${name} policyTypes [${effectivePolicyTypes(np).join(', ')}] does not cover ${direction} — its ${direction} rules are not attached to the of-host pod`
    )
  }
  return out
}

/// A default-deny policy by EFFECT, not by name: selects all pods in
/// the namespace (structurally empty podSelector), covers both
/// directions, and carries no allow rules. Anything less leaves the
/// rest of the namespace open to whichever pods no allow policy
/// selects.
function isDefaultDenyPolicy(np, ctx) {
  if (namespaceAttachFailure(np, ctx)) return false
  if (!selectorSelectsAllPods(np.spec?.podSelector)) return false
  const types = effectivePolicyTypes(np)
  if (!types.includes('Ingress') || !types.includes('Egress')) return false
  if (Array.isArray(np.spec?.ingress) && np.spec.ingress.length > 0) return false
  if (Array.isArray(np.spec?.egress) && np.spec.egress.length > 0) return false
  return true
}

/// Full-stack attachment posture (the gate in validateRendered): with
/// an of-host Deployment rendered, a default-deny-all policy must
/// exist in its namespace and at least one Ingress-covering and one
/// Egress-covering NetworkPolicy must actually select the of-host
/// pod. Policy-only fragments return nothing here — the named-policy
/// checks (tenantIngress/tenantEgress/dataEgress) verify those
/// policies against the canonical of-host labels directly.
export function networkPolicyAttachmentFailures(rendered) {
  const out = []
  let docs
  try {
    docs = parseDocs(rendered)
  } catch {
    return out // unparsable text is reported by the other checks
  }
  const ctx = hostPodContext(docs)
  if (!ctx.dep) return out
  const policies = docs.filter((d) => d.kind === 'NetworkPolicy')
  if (!policies.some((np) => isDefaultDenyPolicy(np, ctx))) {
    out.push(
      `NetworkPolicy default-deny-all is missing or ineffective — require a policy in namespace ${ctx.namespace} with podSelector {} selecting all pods, policyTypes [Ingress, Egress], and no ingress/egress allow rules (default-deny)`
    )
  }
  for (const direction of ['Ingress', 'Egress']) {
    // Coverage means an ALLOW policy for that direction attaches:
    // the default-deny-all policy (empty selector, no rules) selects
    // the pod too, but it intentionally allows nothing.
    const covered = policies.some(
      (np) =>
        Array.isArray(np.spec?.[direction.toLowerCase()]) &&
        np.spec[direction.toLowerCase()].length > 0 &&
        attachmentFailuresFor(np, ctx, direction).length === 0
    )
    if (!covered) {
      out.push(
        direction === 'Ingress'
          ? `no Ingress NetworkPolicy selects the of-host pod in namespace ${ctx.namespace} — the tenant ingress port 8080 is not policy-protected (policy is not attached to the of-host pod)`
          : `no Egress NetworkPolicy selects the of-host pod in namespace ${ctx.namespace} — tenant egress to private/cluster space is not policy-bounded (policy is not attached to the of-host pod)`
      )
    }
  }
  return out
}

/// Kvrocks 6666 / S3 9000 egress must exist (documented defaults). The
/// checker cannot read kvrocks-url (a Secret) or compare it with the
/// [s3] endpoint — it only guards that the policy still carries ports.
export function dataEgressFailures(rendered) {
  const docs = docsOf(rendered)
  // Fail closed (RV-R199 review): a real stack (Deployment/Ingress) with
  // NO NetworkPolicy means an overlay deleted the egress policy.
  if (!docs.some((x) => docKind(x) === 'NetworkPolicy')) {
    return docs.some((x) => ['Deployment', 'Ingress'].includes(docKind(x)))
      ? ['NetworkPolicy of-host-data-egress (Kvrocks/S3 egress) is missing']
      : []
  }
  const d = docs.find((x) => docKind(x) === 'NetworkPolicy' && docName(x) === 'of-host-data-egress')
  if (!d) return ['NetworkPolicy of-host-data-egress (Kvrocks/S3 egress) is missing']
  // Attachment: finding the policy by name proves nothing about
  // whether it selects the of-host pod — a retargeted podSelector,
  // wrong namespace, or policyTypes without Egress leaves the data
  // ports unadmitted in practice. Fail before the port checks.
  let parsedDocs
  try {
    parsedDocs = parseDocs(rendered)
  } catch {
    parsedDocs = null
  }
  if (parsedDocs) {
    const np = parsedDocs.find(
      (x) => x.kind === 'NetworkPolicy' && x.metadata?.name === 'of-host-data-egress'
    )
    if (np) {
      const attach = attachmentFailuresFor(np, hostPodContext(parsedDocs), 'Egress')
      if (attach.length) return attach
    }
  }
  const out = []
  // Overlays may patch the Kvrocks/S3 ports, so the defaults (6666/9000)
  // are NOT hard-coded here: require at least two distinct, valid
  // numeric ports (Kvrocks + S3) and reject non-numeric/out-of-range.
  const ports = [...d.matchAll(/(?:^|[\s{,-])port:\s*([^\s,}]+)/gm)].map((m) =>
    m[1].replace(/['"]/g, '')
  )
  for (const p of ports) {
    if (!/^\d+$/.test(p) || Number(p) < 1 || Number(p) > 65535) {
      out.push(
        `NetworkPolicy of-host-data-egress has invalid egress port '${p}' (need integer 1-65535)`
      )
    }
  }
  // Kvrocks is OPTIONAL in v1: a rendered provider config without a
  // [kvrocks] table (KV ops fail closed with RESOURCE_UNAVAILABLE) needs
  // only the S3 port. Without a recognisable provider config (policy-only
  // render) keep the conservative two-port requirement.
  const providerCfg = /^\s*cursorSecretFile\s*=/m.test(rendered)
  const needKvPort = !providerCfg || /^\s*\[kvrocks\]/m.test(rendered)
  if (new Set(ports).size < (needKvPort ? 2 : 1)) {
    out.push(
      needKvPort
        ? 'NetworkPolicy of-host-data-egress needs at least two distinct egress ports (Kvrocks and S3)'
        : 'NetworkPolicy of-host-data-egress needs at least one egress port (S3)'
    )
  }
  return out
}

/// S3-compatible object store (Cloudflare R2): credentials are mounted as
/// 0600 FILES from the out-of-band `of-secrets` Secret (never inline), and
/// of-sql needs HTTPS egress to the endpoint. Active only when the rendered
/// configs actually use an s3 backend/table.
export function s3Failures(rendered) {
  const out = []
  const docs = docsOf(rendered)
  const fileKeys = [
    ...rendered.matchAll(/^\s*(accessKeyFile|secretKeyFile)\s*=\s*["']([^"']*)["']/gm),
  ]
  for (const [, key, path] of fileKeys) {
    const want = key === 'accessKeyFile' ? 's3-access-key' : 's3-secret-key'
    if (path !== `/run/of/secrets/${want}`) {
      out.push(
        `s3 ${key} must be /run/of/secrets/${want} (init-normalized copy of the of-secrets key), got '${path}'`
      )
    }
  }
  for (const m of rendered.matchAll(/^\s*(accessKeyEnv|secretKeyEnv)\s*=\s*["']([^"']*)["']/gm)) {
    // accessKeyEnv/secretKeyEnv only appear in the R2 binding store tables
    // (provider [s3] / cell [storage_purge.s3]); of-sql + placement use
    // FILE credentials. Pinned to the dedicated r2-binding-* Secret keys.
    const want = m[1] === 'accessKeyEnv' ? 'OF_R2_BINDING_ACCESS_KEY' : 'OF_R2_BINDING_SECRET_KEY'
    if (m[2] !== want) out.push(`s3 ${m[1]} must be ${want}, got '${m[2]}'`)
  }
  const usesS3 =
    fileKeys.length > 0 ||
    /^\s*\[(?:s3|persistence\.s3|placement\.s3)\]/m.test(rendered) ||
    /^\s*backend\s*=\s*["']s3["']/m.test(rendered)
  if (!usesS3) return out
  const deployments = docs.filter((d) => docKind(d) === 'Deployment')
  if (deployments.length > 0) {
    for (const k of ['s3-access-key', 's3-secret-key']) {
      if (!deployments.some((d) => new RegExp(`key:\\s*${k}\\b`).test(d))) {
        out.push(`s3 backend configured but no Deployment mounts of-secrets key '${k}'`)
      }
    }
  }
  const sqlCfg = docs.find((d) => /^\s*\[persistence\]/m.test(d)) ?? ''
  if (
    /^\s*backend\s*=\s*["']s3["']/m.test(sqlCfg) &&
    docs.some((d) => docKind(d) === 'NetworkPolicy')
  ) {
    const np = docs.find((d) => docKind(d) === 'NetworkPolicy' && docName(d) === 'of-sql-s3-egress')
    if (!np || !/port:\s*['"]?443['"]?\b/.test(np) || !/protocol:\s*TCP/.test(np)) {
      out.push(
        'NetworkPolicy of-sql-s3-egress must allow TCP 443 egress to the S3-compatible endpoint (of-sql backend = "s3")'
      )
    }
  }
  return out
}

const MEM_UNITS = { Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, K: 1e3, M: 1e6, G: 1e9 }
const memBytes = (v) => {
  const m = /^(\d+)(Ki|Mi|Gi|K|M|G)?$/.exec(String(v).replace(/['"]/g, ''))
  return m ? Number(m[1]) * (m[2] ? MEM_UNITS[m[2]] : 1) : null
}
/// Fixed headroom above the per-tenant RSS cap for the host's own runtime.
export const HOST_MEMORY_MARGIN_BYTES = 256 * 1024 ** 2

/// RV-R55 workload posture for each Deployment document:
///  - replicas=1 + a PVC mount => strategy Recreate (no RollingUpdate overlap
///    of two writers on one RWO volume / static cell identity);
///  - every emptyDir has a sizeLimit; every container has ephemeral-storage
///    request AND limit;
///  - ConfigMap volume refs carry a content-hash suffix (or the pod template
///    a checksum/config annotation) so a config change rolls the pod;
///  - of-host container memory limit >= toml [limits] maxRssBytes + margin.
function workloadFailures(rendered) {
  const out = []
  const docs = docsOf(rendered)
  const rssMatch = /maxRssBytes\s*=\s*(\d+)/.exec(rendered)
  for (const d of docs) {
    if (docKind(d) !== 'Deployment') continue
    const name = /^ {2}name:\s*["']?([^"'\s]+)/m.exec(d)?.[1] ?? docName(d)
    const tag = `Deployment ${name}`
    if (/^ {2}replicas:\s*1\s*$/m.test(d) && /persistentVolumeClaim:/.test(d)) {
      if (!/^ {2}strategy:\s*\n {4}type:\s*Recreate\s*$/m.test(d)) {
        out.push(`${tag}: single-replica Deployment with a PVC must use strategy.type Recreate`)
      }
    }
    for (const m of d.matchAll(/emptyDir:([^\n]*)\n?( *)([^\n]*)/g)) {
      const inline = m[1].trim()
      if (inline === '{}' || (inline === '' && !/^sizeLimit:/.test(m[3]))) {
        out.push(`${tag}: emptyDir without sizeLimit`)
      }
    }
    const containers = [...d.matchAll(/^\s*(?:-\s+)?image:\s*\S+/gm)].length
    const es = [...d.matchAll(/ephemeral-storage:\s*\S+/g)].length
    if (es < containers * 2) {
      out.push(`${tag}: every container needs ephemeral-storage requests and limits`)
    }
    const hashed = /checksum\/config:/.test(d)
    for (const m of d.matchAll(/configMap:\s*\n\s*name:\s*(\S+)/g)) {
      if (!hashed && !/-[a-z0-9]{10}$/.test(m[1])) {
        out.push(
          `${tag}: ConfigMap ${m[1]} has no content-hash name suffix (disableNameSuffixHash?) — config changes would not restart the pod`
        )
      }
    }
    if (name === 'of-host' && rssMatch) {
      // Rendered keys are sorted: the container's `name: of-host` is
      // followed by ports, then resources (limits before requests).
      const at = d.search(/^\s+name: of-host\n\s+ports:/m)
      const lim = at < 0 ? undefined : /limits:\s*\n[\s\S]*?memory:\s*(\S+)/.exec(d.slice(at))?.[1]
      const bytes = lim ? memBytes(lim) : null
      if (bytes === null || bytes < Number(rssMatch[1]) + HOST_MEMORY_MARGIN_BYTES) {
        out.push(`${tag}: of-host memory limit must be >= [limits] maxRssBytes + 256Mi`)
      }
    }
  }
  return out
}

/// RV-R72: dev-only / insecure TOML values must never reach a deployable
/// overlay (the binaries also refuse them at startup — this is the
/// pre-flight). Only the key name is reported, never surrounding values.
export function devConfigFailures(rendered) {
  const out = []
  if (/^\s*allowDevBackend\s*=\s*true\b/m.test(rendered)) {
    out.push('dev-only config: allowDevBackend = true is forbidden in a deployable overlay')
  }
  if (/^\s*backend\s*=\s*["']none["']/m.test(rendered)) {
    out.push('dev-only config: persistence backend = "none" is forbidden in a deployable overlay')
  }
  // The cell-controller's `[d1sql].endpoint` is the in-cluster of-sql data
  // plane (cleartext, HMAC-signed, like the provider's `[ofSql].addr`); its
  // shape is enforced by configContractFailures. Every OTHER http:// endpoint
  // (object stores) still fails: strip only the `[d1sql]` table body.
  const withoutD1sql = rendered.replace(/^[ \t]*\[d1sql\][ \t]*\n(?:(?![ \t]*\[).*\n?)*/gm, '')
  // The R2 binding store tables (provider `[s3]`, cell `[storage_purge.s3]`)
  // may address an in-cluster object store over cleartext ONLY at the strict
  // `http://<svc>.<ns>.svc[.cluster.local]:<port>` shape; r2BindingFailures
  // then requires of-host-data-egress to admit exactly that namespace +
  // port (fail closed when the policy is absent). Any other http endpoint in
  // these tables (bare host, localhost, external) still fails here.
  const withoutClusterR2 = withoutD1sql.replace(
    /^[ \t]*\[(?:s3|storage_purge\.s3)\][ \t]*\n(?:(?![ \t]*\[).*\n?)*/gm,
    (body) => {
      const ep = /^\s*endpoint\s*=\s*["']([^"']*)["']/m.exec(body)?.[1]
      return ep !== undefined && R2_CLUSTER_ENDPOINT.test(ep)
        ? body.replace(/^\s*endpoint\s*=.*$/m, '')
        : body
    }
  )
  if (/^\s*endpoint\s*=\s*["']http:\/\//im.test(withoutClusterR2)) {
    out.push('insecure config: object-store endpoint must be https')
  }
  return out
}

/// RV-R66: durability posture. fs persistence on the same PVC as the
/// local DB, and a of-host without an object-store [placement], both mean
/// a single copy of D1/Queue/DO/workflow state. A deployable overlay must
/// use s3; template overlays (internal-test/example) may stay single-copy
/// only by carrying the explicit acknowledgement flag (the binaries
/// refuse to start without it).
export function durabilityFailures(rendered, { template = false } = {}) {
  const out = []
  for (const d of docsOf(rendered)) {
    if (/^\s*\[persistence\]/m.test(d)) {
      const fs = /^\s*backend\s*=\s*["']fs["']/m.test(d)
      const ack = /^\s*allowSameDeviceDurability\s*=\s*true\b/m.test(d)
      if (fs && (!template || !ack)) {
        out.push(
          template
            ? 'single-copy durability: of-sql backend = "fs" needs allowSameDeviceDurability = true (no disaster recovery)'
            : 'single-copy durability: of-sql backend = "fs" is forbidden in a deployable overlay (use s3)'
        )
      }
      if (ack && !template) {
        out.push(
          'dev-only config: allowSameDeviceDurability = true is forbidden in a deployable overlay'
        )
      }
    }
    if (/^\s*doStorageDir\s*=/m.test(d)) {
      const s3 = /^\s*\[placement\][\s\S]*?^\s*backend\s*=\s*["']s3["']/m.test(d)
      const ack = /^\s*allowLocalDurability\s*=\s*true\b/m.test(d)
      if (!s3 && (!template || !ack)) {
        out.push(
          template
            ? 'single-copy durability: of-host without [placement] backend = "s3" needs allowLocalDurability = true (DO/workflow state is single-copy)'
            : 'single-copy durability: of-host requires [placement] backend = "s3" in a deployable overlay'
        )
      }
      if (ack && !template) {
        out.push(
          'dev-only config: allowLocalDurability = true is forbidden in a deployable overlay'
        )
      }
    }
  }
  return out
}

/// Pod Security posture. Base is pure `restricted`. Every container and
/// initContainer must spell the restricted securityContext out
/// EXPLICITLY — runAsNonRoot=true, a non-zero runAsUser,
/// allowPrivilegeEscalation=false, readOnlyRootFilesystem=true and
/// capabilities.drop=[ALL] with no added capabilities. An absent field
/// inherits the container runtime/image default (root, default
/// capability set, escalation allowed), so "not explicitly bad" is not
/// safe.
///
/// The ONLY sanctioned root workload is the first init `of-data-perms`
/// from the opt-in components/local-path-perms (fsGroup-less PVs such as
/// k3s local-path): exact name + command shape + CHOWN/FOWNER caps +
/// PVC-only mounts, and only with the namespace at
/// enforce=baseline / audit,warn=restricted.
///
/// The openflare-system Namespace must be present on every render with
/// audit=warn=restricted, and enforce=restricted unless of-data-perms is
/// rendered (then baseline). The PSS labels are the backstop when a
/// container ever loses its explicit fields; gating them on permsSeen
/// meant stripping a securityContext and the labels passed unnoticed.
/// A local-path PVC without the component fails (explicit
/// storageClassName only — an unset class cannot be resolved offline).
export const DATA_PERMS_NAME = 'of-data-perms'

function parseDocs(rendered) {
  const out = []
  for (const d of parseAllDocuments(rendered)) {
    const js = d.toJS()
    if (js && typeof js === 'object') out.push(js)
  }
  return out
}

/// Violations of the explicitly declared `restricted` container
/// securityContext (empty = every field present). Absent fields are
/// violations, not passes: the kubelet/container runtime then applies
/// its own defaults, and the namespace enforce label is only a backstop
/// (it can be patched away in the same overlay).
export function restrictedShapeViolations(c) {
  const out = []
  const sc = c.securityContext ?? {}
  if (sc.runAsNonRoot !== true) out.push('runAsNonRoot must be true')
  if (!Number.isInteger(sc.runAsUser) || sc.runAsUser <= 0) {
    out.push('runAsUser must be a non-zero integer uid')
  }
  if (sc.allowPrivilegeEscalation !== false) out.push('allowPrivilegeEscalation must be false')
  if (sc.readOnlyRootFilesystem !== true) out.push('readOnlyRootFilesystem must be true')
  if (sc.privileged === true) out.push('privileged is forbidden')
  if (JSON.stringify(sc.capabilities?.drop) !== JSON.stringify(['ALL'])) {
    out.push('capabilities.drop must be [ALL]')
  }
  if ((sc.capabilities?.add ?? []).length > 0) out.push('capabilities.add must be empty')
  return out
}

/// Violations of the sanctioned of-data-perms shape (empty = exact match).
export function dataPermsShapeViolations(c, spec, isFirstInit) {
  const out = []
  const sc = c.securityContext ?? {}
  const pvcVols = new Set(
    (spec.volumes ?? []).filter((v) => v.persistentVolumeClaim).map((v) => v.name)
  )
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  if (!isFirstInit) out.push('must be the first initContainer')
  if (sc.runAsUser !== 0) out.push('runAsUser must be 0')
  if (sc.allowPrivilegeEscalation !== false) out.push('allowPrivilegeEscalation must be false')
  if (sc.readOnlyRootFilesystem !== true) out.push('readOnlyRootFilesystem must be true')
  if (sc.privileged) out.push('privileged is forbidden')
  if (!eq(sc.capabilities?.drop, ['ALL'])) out.push('capabilities.drop must be [ALL]')
  if (!eq([...(sc.capabilities?.add ?? [])].sort(), ['CHOWN', 'FOWNER'])) {
    out.push('capabilities.add must be exactly [CHOWN, FOWNER]')
  }
  const mounts = c.volumeMounts ?? []
  if (mounts.length === 0 || mounts.some((m) => !pvcVols.has(m.name)))
    out.push('must mount PVC volumes only')
  const paths = mounts.map((m) => String(m.mountPath)).join(' ')
  const lines = [...(c.command ?? []), ...(c.args ?? [])]
    .join('\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const want = ['/bin/sh', '-ec', 'set -eu', `chown 10001:10001 ${paths}`, `chmod 2770 ${paths}`]
  if (!eq(lines, want))
    out.push(
      'command must be exactly chown 10001:10001 + chmod 2770 on the PVC mount roots (gid=fsGroup+setgid+g+rwx is what fsGroupChangePolicy OnRootMismatch treats as already-correct)'
    )
  return out
}

export function podSecurityFailures(rendered) {
  const out = []
  let docs
  try {
    docs = parseDocs(rendered)
  } catch {
    return out // unparsable text is reported by the other checks
  }
  const ns = docs.find((d) => d.kind === 'Namespace' && d.metadata?.name === 'openflare-system')
  const labels = ns?.metadata?.labels ?? {}
  const enforce = labels['pod-security.kubernetes.io/enforce']
  const audit = labels['pod-security.kubernetes.io/audit']
  const warn = labels['pod-security.kubernetes.io/warn']
  const localPathClaims = new Set(
    docs
      .filter(
        (d) => d.kind === 'PersistentVolumeClaim' && d.spec?.storageClassName === 'local-path'
      )
      .map((d) => d.metadata?.name)
  )
  let permsSeen = false
  const coveredClaims = new Set()
  for (const w of docs.filter((d) => ['Deployment', 'StatefulSet', 'DaemonSet'].includes(d.kind))) {
    const spec = w.spec?.template?.spec ?? {}
    const inits = spec.initContainers ?? []
    const claimOf = (volName) =>
      (spec.volumes ?? []).find((v) => v.name === volName)?.persistentVolumeClaim?.claimName
    for (const [kind, list] of [
      ['initContainer', inits],
      ['container', spec.containers ?? []],
    ]) {
      list.forEach((c, i) => {
        const tag = `${w.metadata?.name}/${c.name}`
        if (kind === 'initContainer' && c.name === DATA_PERMS_NAME) {
          permsSeen = true
          for (const v of dataPermsShapeViolations(c, spec, i === 0))
            out.push(`pod-security: ${tag}: ${v}`)
          for (const m of c.volumeMounts ?? []) {
            const claim = claimOf(m.name)
            if (claim) coveredClaims.add(claim)
          }
          return
        }
        const violations = restrictedShapeViolations(c)
        if (violations.length) {
          out.push(
            `pod-security: ${tag}: ${kind} must declare the restricted securityContext explicitly (${violations.join('; ')}; only the ${DATA_PERMS_NAME} init is sanctioned)`
          )
        }
      })
    }
  }
  if (!ns) {
    out.push(
      'pod-security: openflare-system Namespace is missing — the PSS enforce/audit/warn labels cannot be verified'
    )
  } else {
    if (permsSeen && enforce !== 'baseline') {
      out.push(
        `pod-security: ${DATA_PERMS_NAME} needs namespace enforce=baseline (got ${enforce ?? 'unset'})`
      )
    } else if (!permsSeen && enforce !== 'restricted') {
      out.push(`pod-security: namespace enforce must be restricted (got ${enforce ?? 'unset'})`)
    }
    if (audit !== 'restricted')
      out.push(`pod-security: namespace audit must stay restricted (got ${audit ?? 'unset'})`)
    if (warn !== 'restricted')
      out.push(`pod-security: namespace warn must stay restricted (got ${warn ?? 'unset'})`)
  }
  for (const claim of localPathClaims) {
    if (!coveredClaims.has(claim)) {
      out.push(
        `local-path PVC ${claim} has no ${DATA_PERMS_NAME} init: local-path ignores fsGroup and of-securefs rejects the world-writable PV root — enable components/local-path-perms in the overlay`
      )
    }
  }
  return out
}

/// Bug 1: kubelet re-applies fsGroup recursively on EVERY Pod start of a
/// PVC-backed pod unless `fsGroupChangePolicy: OnRootMismatch` — turning
/// securefs 0700/0711 dirs into 2770 (securefs then refuses them and the
/// cache silently degrades). Every workload that mounts a PVC and sets
/// fsGroup MUST declare OnRootMismatch (an unset policy defaults to
/// Always). A pod without fsGroup is unaffected.
export function fsGroupPolicyFailures(rendered) {
  const out = []
  let docs
  try {
    docs = parseDocs(rendered)
  } catch {
    return out
  }
  for (const w of docs.filter((d) => ['Deployment', 'StatefulSet', 'DaemonSet'].includes(d.kind))) {
    const spec = w.spec?.template?.spec ?? {}
    const usesPvc = (spec.volumes ?? []).some((v) => v.persistentVolumeClaim)
    const sc = spec.securityContext ?? {}
    if (usesPvc && sc.fsGroup !== undefined && sc.fsGroupChangePolicy !== 'OnRootMismatch') {
      out.push(
        `fsgroup: ${w.metadata?.name}: PVC-backed pod sets fsGroup without fsGroupChangePolicy: OnRootMismatch (kubelet would recursively chmod securefs dirs to 2770 on every start)`
      )
    }
  }
  return out
}

const CLUSTER_SVC_ENDPOINT =
  /^http:\/\/(?:localhost|127(?:\.\d{1,3}){3}|[a-z0-9]([-a-z0-9]*[a-z0-9])?\.[a-z0-9]([-a-z0-9]*[a-z0-9])?\.svc(?:\.cluster\.local)?):[1-9]\d{0,4}\/?$/

/// Bugs 2 + 3: cross-file config contracts on the rendered ConfigMaps.
///   - cell-controller.toml MUST carry `[d1sql]` (of-sql is a separate
///     Pod; without it d1/queue capability is never reported) whose
///     endpoint is loopback or an in-cluster Service DNS name (never a
///     public host) and whose auth_secret_file is the same secret the
///     provider's [ofSql].authSecretFile uses.
///   - of-provider.toml MUST carry `[assets] dir` equal to the host's
///     `[assets] dir` (else every ASSETS route is 503).
/// Only checked when the rendered config set is present (a bare overlay
/// without the generated ConfigMaps is reported by the other checks).
export function configContractFailures(rendered) {
  const out = []
  let docs
  try {
    docs = parseDocs(rendered)
  } catch {
    return out
  }
  const files = {}
  for (const d of docs.filter((x) => x.kind === 'ConfigMap')) {
    for (const [k, v] of Object.entries(d.data ?? {})) {
      if (k.endsWith('.toml')) {
        try {
          files[k] = parseToml(String(v))
        } catch {
          out.push(`config: ${k} is not valid TOML`)
        }
      }
    }
  }
  const cell = files['cell-controller.toml']
  const provider = files['of-provider.toml']
  const host = files['of-host.toml']
  if (cell) {
    const d1 = cell.d1sql
    if (!d1) {
      out.push(
        'config: cell-controller.toml has no [d1sql] (of-sql is a separate Pod; D1/queue capability would never be reported)'
      )
    } else {
      if (typeof d1.endpoint !== 'string' || !CLUSTER_SVC_ENDPOINT.test(d1.endpoint)) {
        out.push(
          `config: cell-controller.toml [d1sql].endpoint must be http loopback or <svc>.<ns>.svc[.cluster.local]:<port> (got ${JSON.stringify(d1.endpoint)})`
        )
      }
      if (
        provider?.ofSql?.authSecretFile &&
        d1.auth_secret_file !== provider.ofSql.authSecretFile
      ) {
        out.push(
          'config: cell-controller [d1sql].auth_secret_file must equal of-provider [ofSql].authSecretFile (one shared of-sql secret)'
        )
      }
    }
  }
  if (provider && host?.assets?.dir) {
    if (provider.assets?.dir !== host.assets.dir) {
      out.push(
        `config: of-provider.toml [assets].dir must equal of-host.toml [assets].dir (${host.assets.dir}); otherwise ASSETS routes answer 503 ASSETS_ROUTE_UNAVAILABLE`
      )
    }
  }
  return out
}

/// Desired-state revision fence (runtime #1153): when of-host runs in
/// assignment mode its config parser requires `[desired].fenceFile`, and the
/// file must live on durable writable storage. Putting it on the pod-shared
/// delivery emptyDir or a tmpfs lets the watermark reset on restart, so a
/// replayed older signed snapshot would be accepted again. Check the path
/// resolves under a writable PVC-backed mount of the of-host container.
export function desiredFenceFailures(rendered) {
  const out = []
  let docs
  try {
    docs = parseDocs(rendered)
  } catch {
    return out
  }
  const files = {}
  for (const d of docs.filter((x) => x.kind === 'ConfigMap')) {
    for (const [k, v] of Object.entries(d.data ?? {})) {
      if (k.endsWith('.toml')) {
        try {
          files[k] = parseToml(String(v))
        } catch {
          // malformed toml is already reported by configContractFailures
        }
      }
    }
  }
  const host = files['of-host.toml']
  if (!host?.desired || host.desired.assignmentFile === undefined) return out
  const fence = host.desired.fenceFile
  if (typeof fence !== 'string' || fence.trim() === '' || !fence.startsWith('/')) {
    out.push(
      `desired: of-host.toml [desired].fenceFile must be an absolute path when assignmentFile is set (got ${JSON.stringify(fence)}) — of-host refuses to start without it`
    )
    return out
  }
  const normalizedFence = posixPath.normalize(fence)
  const dep = docs.find((d) => d.kind === 'Deployment' && d.metadata?.name === 'of-host')
  if (!dep) return out
  const spec = dep.spec?.template?.spec ?? {}
  const container = (spec.containers ?? []).find((c) => c?.name === 'of-host')
  if (!container) return out
  const resolved = resolveMount(container.volumeMounts, normalizedFence)
  if (!resolved) {
    out.push(
      `desired: of-host [desired].fenceFile=${fence} is not under any of-host volumeMount — the fence could not be persisted (of-host writes atomically via tmp+rename beside the file)`
    )
    return out
  }
  if (resolved.mount?.readOnly === true) {
    out.push(
      `desired: of-host mounts ${resolved.volume} at ${resolved.mp} readOnly — [desired].fenceFile=${fence} needs a writable directory for tmp+rename`
    )
  }
  const volume = (spec.volumes ?? []).find((v) => v.name === resolved.volume)
  if (!volume) {
    out.push(
      `desired: of-host [desired].fenceFile=${fence} resolves to volume ${resolved.volume}, which the Deployment does not declare`
    )
  } else if (!volume.persistentVolumeClaim) {
    const kind = volume.emptyDir !== undefined ? 'an emptyDir' : 'a non-PVC volume'
    out.push(
      `desired: of-host [desired].fenceFile=${fence} is on ${kind} (${resolved.volume}) — the revision fence must survive an of-host restart on persistent storage, not the pod-shared delivery emptyDir/tmpfs; use a PVC`
    )
  }
  return out
}

/// KV1: the Kvrocks wiring is a THREE-way contract — provider
/// `[kvrocks]` (KV bindings + data-plane), cell-controller
/// `[storage_purge.kvrocks]` (STORAGE_PURGE + KV data cell-ops), and
/// both containers' `OF_KVROCKS_URL` env (the Secret key the toml
/// `urlEnv` names). One side wired without the other means KV deploys
/// land on a cell that can never serve or purge them — fail the
/// render instead of discovering it at runtime. The data-egress port
/// itself is covered by dataEgressFailures (needKvPort).
export function kvrocksFailures(rendered) {
  const out = []
  let docs
  try {
    docs = parseDocs(rendered)
  } catch {
    return out
  }
  const files = {}
  for (const d of docs.filter((x) => x.kind === 'ConfigMap')) {
    for (const [k, v] of Object.entries(d.data ?? {})) {
      if (k.endsWith('.toml')) {
        try {
          files[k] = parseToml(String(v))
        } catch {
          // malformed toml is already reported by configContractFailures
        }
      }
    }
  }
  const provider = files['of-provider.toml']
  const cell = files['cell-controller.toml']
  const providerKv = provider?.kvrocks
  const cellKv = cell?.storage_purge?.kvrocks
  if (!providerKv && !cellKv) return out
  if (providerKv && !cellKv) {
    out.push(
      'kvrocks: of-provider.toml has [kvrocks] but cell-controller.toml has no [storage_purge.kvrocks] — KV namespaces would be unservable/unpurgeable on this cell'
    )
  }
  if (cellKv && !providerKv) {
    out.push(
      'kvrocks: cell-controller.toml has [storage_purge.kvrocks] but of-provider.toml has no [kvrocks] — purge backend wired with no KV data plane'
    )
  }
  const envs = [providerKv?.urlEnv, cellKv?.urlEnv].filter(Boolean)
  if (providerKv && cellKv && providerKv.urlEnv !== cellKv.urlEnv) {
    out.push(
      `kvrocks: of-provider [kvrocks].urlEnv (${providerKv.urlEnv}) must equal cell-controller [storage_purge.kvrocks].urlEnv (${cellKv.urlEnv}) — one store, one URL`
    )
  }
  const envName = providerKv?.urlEnv ?? cellKv?.urlEnv
  if (typeof envName !== 'string' || envName.length === 0) {
    out.push(
      'kvrocks: urlEnv must name the env var carrying the Kvrocks URL (expected OF_KVROCKS_URL)'
    )
    return out
  }
  for (const name of envs) {
    if (name !== 'OF_KVROCKS_URL') {
      out.push(
        `kvrocks: urlEnv must be OF_KVROCKS_URL (got ${name}) — the name is pinned with the of-secrets kvrocks-url key`
      )
    }
  }
  // Both containers in the of-host Deployment must receive the env.
  const dep = docs.find((d) => d.kind === 'Deployment' && d.metadata?.name === 'of-host')
  const containers = dep?.spec?.template?.spec?.containers ?? []
  if (dep) {
    for (const cname of ['of-provider', 'cell-controller']) {
      const c = containers.find((x) => x?.name === cname)
      const has = (c?.env ?? []).some((e) => e?.name === envName)
      if (!has) {
        out.push(
          `kvrocks: Deployment of-host container ${cname} has no env ${envName} — [kvrocks]/[storage_purge.kvrocks] urlEnv would resolve to nothing`
        )
      }
    }
  }
  // Data egress must allow the Kvrocks port (default 6666 — keep in
  // sync with kvrocks-url when the store listens elsewhere).
  const np = docs.find(
    (d) => d.kind === 'NetworkPolicy' && d.metadata?.name === 'of-host-data-egress'
  )
  if (np) {
    const ports = (np.spec?.egress ?? []).flatMap((r) => r?.ports ?? []).map((p) => Number(p?.port))
    if (!ports.includes(6666)) {
      out.push(
        'kvrocks: NetworkPolicy of-host-data-egress must allow TCP port 6666 (Kvrocks) when [kvrocks] is configured'
      )
    }
  }
  return out
}

/// R2 binding store is a THREE-way contract like Kvrocks: provider `[s3]`
/// (R2 bindings), cell-controller `[storage_purge.s3]` (STORAGE_PURGE + R2
/// data cell-ops), and both containers' env sourced from the dedicated
/// of-secrets keys r2-binding-access-key / r2-binding-secret-key. The two
/// tables must address the SAME store (endpoint/region/bucket/env/
/// conditionalWrites/multipartTtlMs identical, defaults applied) -
/// otherwise purge/import writes land somewhere the binding never reads.
/// An in-cluster http endpoint `http://<svc>.<ns>.svc[.cluster.local]:<port>`
/// additionally needs of-host-data-egress to admit that namespace AND port.
/// Strict in-cluster Service shape for a cleartext R2 binding store
/// (lowercase DNS-1123 labels, explicit port, no userinfo/path/query).
const R2_CLUSTER_ENDPOINT =
  /^http:\/\/([a-z0-9](?:[-a-z0-9]*[a-z0-9])?)\.([a-z0-9](?:[-a-z0-9]*[a-z0-9])?)\.svc(?:\.cluster\.local)?:([1-9]\d{0,4})\/?$/
const R2_BINDING_ENV = {
  accessKeyEnv: ['OF_R2_BINDING_ACCESS_KEY', 'r2-binding-access-key'],
  secretKeyEnv: ['OF_R2_BINDING_SECRET_KEY', 'r2-binding-secret-key'],
}
/** @type {Array<[string, unknown]>} */
const R2_LOCKSTEP_KEYS = [
  ['endpoint', undefined],
  ['region', undefined],
  ['bucket', undefined],
  ['accessKeyEnv', undefined],
  ['secretKeyEnv', undefined],
  ['conditionalWrites', true],
  ['multipartTtlMs', 604800000],
]
/// Workers Cache purge and traffic analytics are each a TWO-container
/// contract over ONE token: of-host mounts its loopback route
/// (`/internal/cache/purge`, `/internal/traffic/collect`) only when the
/// env is set, and the cell-controller section ([cache_purge] executor,
/// [traffic_analytics] collector) authenticates with the same value (its
/// tokenEnv names the env). Wiring one side without the other means the
/// cell either claims a capability against pods that mount no route, or
/// mounts a route nothing can call — fail the render instead. Absent
/// section => the feature simply stays off, nothing to assert.
function sharedTokenFailures(rendered, { section: name, env, key, what, envDefault = undefined }) {
  const out = []
  let docs
  try {
    docs = parseDocs(rendered)
  } catch {
    return out
  }
  const files = {}
  for (const d of docs.filter((x) => x.kind === 'ConfigMap')) {
    for (const [k, v] of Object.entries(d.data ?? {})) {
      if (k.endsWith('.toml')) {
        try {
          files[k] = parseToml(String(v))
        } catch {
          // malformed toml is already reported by configContractFailures
        }
      }
    }
  }
  const cell = files['cell-controller.toml']
  const section = cell?.[name]
  if (!section) return out
  const envName = section.tokenEnv ?? envDefault
  if (envName !== env) {
    out.push(
      `${name}: tokenEnv must be ${env} (got ${envName}) — the name is pinned with the of-secrets ${key} key`
    )
  }
  const dep = docs.find((d) => d.kind === 'Deployment' && d.metadata?.name === 'of-host')
  const containers = dep?.spec?.template?.spec?.containers ?? []
  if (dep) {
    for (const cname of ['of-host', 'cell-controller']) {
      const c = containers.find((x) => x?.name === cname)
      const has = (c?.env ?? []).some((e) => e?.name === envName)
      if (!has) {
        out.push(
          `${name}: Deployment of-host container ${cname} has no env ${envName} — the ${what} is half-wired (one side of host/controller cannot authenticate)`
        )
      }
    }
  }
  return out
}

export function cachePurgeFailures(rendered) {
  return sharedTokenFailures(rendered, {
    section: 'cache_purge',
    env: 'OF_CACHE_PURGE_TOKEN',
    key: 'cache-purge-token',
    what: 'purge channel',
  })
}

export function trafficAnalyticsFailures(rendered) {
  return sharedTokenFailures(rendered, {
    section: 'traffic_analytics',
    env: 'OF_TRAFFIC_ANALYTICS_TOKEN',
    key: 'traffic-analytics-token',
    what: 'traffic collector',
    // runtime default when tokenEnv is omitted (openflare#384)
    envDefault: 'OF_TRAFFIC_ANALYTICS_TOKEN',
  })
}

export function cacheUpperFailures(rendered) {
  const out = []
  let docs
  try {
    docs = parseDocs(rendered)
  } catch {
    return out
  }
  const files = {}
  for (const d of docs.filter((x) => x.kind === 'ConfigMap')) {
    for (const [k, v] of Object.entries(d.data ?? {})) {
      if (k.endsWith('.toml')) {
        try {
          files[k] = parseToml(String(v))
        } catch {
          // malformed toml is already reported by configContractFailures
        }
      }
    }
  }
  const section = files['of-host.toml']?.cacheUpper
  const dep = docs.find((d) => d.kind === 'Deployment' && d.metadata?.name === 'of-host')
  const container = (dep?.spec?.template?.spec?.containers ?? []).find((c) => c?.name === 'of-host')
  const envs = container?.env ?? []
  const hasValue = (e) =>
    Boolean(e?.valueFrom?.secretKeyRef || e?.valueFrom?.configMapKeyRef) ||
    (typeof e?.value === 'string' && e.value.trim() !== '')
  if (section) {
    const envName = section.urlEnv ?? 'OF_CACHE_UPPER_URL'
    const e = envs.find((x) => x?.name === envName)
    if (!e) {
      out.push(
        `cacheUpper: [cacheUpper] is enabled but the of-host container has no env ${envName} — half-wired; the host would log and stay local-only`
      )
    } else if (!hasValue(e)) {
      out.push(
        `cacheUpper: env ${envName} must be a non-empty URL literal or valueFrom when [cacheUpper] is enabled`
      )
    }
    return out
  }
  const stray = envs.find((x) => x?.name === 'OF_CACHE_UPPER_URL' && hasValue(x))
  if (stray) {
    out.push(
      'cacheUpper: OF_CACHE_UPPER_URL is set but of-host.toml has no [cacheUpper] — the env is inert (misleading)'
    )
  }
  return out
}

/// AE: of-host uploads Analytics Engine parquet to its object-store
/// `[placement]` (prefix `ae/`), and the cell-controller's AE_QUERY
/// executor reads it back through `[objstore]`. They must name the SAME
/// store: a host store without `[objstore]` leaves every AE_QUERY op
/// PENDING forever; an `[objstore]` without a host store queries an
/// empty store. fs roots are resolved through each container's
/// volumeMounts so both sides land on one volume directory.
function resolveMount(mounts, path) {
  let best = null
  for (const m of mounts ?? []) {
    const mp = String(m?.mountPath ?? '').replace(/\/+$/, '')
    if (!mp || (path !== mp && !path.startsWith(`${mp}/`))) continue
    if (!best || mp.length > best.mp.length) best = { mp, m }
  }
  if (!best) return null
  const rel = path.slice(best.mp.length).replace(/^\/+/, '')
  const sub = String(best.m.subPath ?? '').replace(/^\/+|\/+$/g, '')
  // `mount`/`mp` are additive for the vectorize read-only assertion; the
  // AE objstore consumer only reads volume+path.
  return {
    volume: best.m.name,
    path: [sub, rel].filter(Boolean).join('/'),
    mount: best.m,
    mp: best.mp,
  }
}

export function aeObjstoreFailures(rendered) {
  const out = []
  let docs
  try {
    docs = parseDocs(rendered)
  } catch {
    return out
  }
  const files = {}
  for (const d of docs.filter((x) => x.kind === 'ConfigMap')) {
    for (const [k, v] of Object.entries(d.data ?? {})) {
      if (k.endsWith('.toml')) {
        try {
          files[k] = parseToml(String(v))
        } catch {
          // malformed toml is already reported by configContractFailures
        }
      }
    }
  }
  const host = files['of-host.toml']
  const cell = files['cell-controller.toml']
  if (!host || !cell) return out
  const hb = host.placement?.backend
  const hostStore = hb === 'fs' || hb === 's3' ? hb : null
  const cc = cell.objstore
  if (hostStore && !cc) {
    out.push(
      `ae: of-host has an object-store [placement] (backend=${hostStore}) but cell-controller has no [objstore] — AE data syncs but every AE_QUERY op stays PENDING`
    )
    return out
  }
  if (!hostStore && cc) {
    out.push(
      'ae: cell-controller has [objstore] but of-host has no object-store [placement] — AE data never leaves the host, queries see an empty store'
    )
    return out
  }
  if (!hostStore) return out
  if (cc.backend !== hostStore) {
    out.push(
      `ae: backend mismatch — of-host [placement].backend=${hostStore}, cell-controller [objstore].backend=${cc.backend}`
    )
    return out
  }
  if (hostStore === 's3') {
    const a = host.placement.s3 ?? {}
    const b = cc.s3 ?? {}
    for (const f of ['endpoint', 'region', 'bucket', 'prefix']) {
      if ((a[f] ?? '') !== (b[f] ?? '')) {
        out.push(
          `ae: s3 ${f} differs — of-host [placement.s3].${f}=${JSON.stringify(a[f] ?? '')}, cell-controller [objstore.s3].${f}=${JSON.stringify(b[f] ?? '')}`
        )
      }
    }
    for (const [key, want] of [
      ['access_key_file', '/run/of/secrets/s3-access-key'],
      ['secret_key_file', '/run/of/secrets/s3-secret-key'],
    ]) {
      if (b[key] !== want) {
        out.push(
          `ae: cell-controller [objstore.s3].${key} must be ${want} (init-normalized copy of the of-secrets key), got ${JSON.stringify(b[key])}`
        )
      }
    }
    return out
  }
  const dep = docs.find((d) => d.kind === 'Deployment' && d.metadata?.name === 'of-host')
  if (!dep) return out
  const containers = dep.spec?.template?.spec?.containers ?? []
  const mountsOf = (n) => containers.find((c) => c?.name === n)?.volumeMounts
  const hr = String(host.placement.fs?.root ?? '')
  const cr = String(cc.fs?.root ?? '')
  const h = resolveMount(mountsOf('of-host'), hr)
  const c = resolveMount(mountsOf('cell-controller'), cr)
  if (!h || !c || h.volume !== c.volume || h.path !== c.path) {
    out.push(
      `ae: fs roots are not the same directory — of-host [placement.fs].root=${hr} (${h ? `${h.volume}:/${h.path}` : 'unmounted'}), cell-controller [objstore.fs].root=${cr} (${c ? `${c.volume}:/${c.path}` : 'unmounted'})`
    )
  }
  return out
}

export function r2BindingFailures(rendered) {
  const out = []
  let docs
  try {
    docs = parseDocs(rendered)
  } catch {
    return out
  }
  const files = {}
  for (const d of docs.filter((x) => x.kind === 'ConfigMap')) {
    for (const [k, v] of Object.entries(d.data ?? {})) {
      if (k.endsWith('.toml')) {
        try {
          files[k] = parseToml(String(v))
        } catch {
          // malformed toml is already reported by configContractFailures
        }
      }
    }
  }
  const prov = files['of-provider.toml']?.s3
  const cell = files['cell-controller.toml']?.storage_purge?.s3
  if (!prov && !cell) return out
  if (prov && !cell) {
    out.push(
      'r2: of-provider.toml has [s3] but cell-controller.toml has no [storage_purge.s3] - R2 buckets would be unpurgeable and R2 data cell-ops unavailable on this cell'
    )
  }
  if (cell && !prov) {
    out.push(
      'r2: cell-controller.toml has [storage_purge.s3] but of-provider.toml has no [s3] - purge backend wired with no R2 binding store'
    )
  }
  if (prov && cell) {
    for (const [k, dflt] of R2_LOCKSTEP_KEYS) {
      const a = prov[k] ?? dflt
      const b = cell[k] ?? dflt
      if (a !== b) {
        out.push(
          `r2: of-provider [s3].${k} (${String(a)}) must equal cell-controller [storage_purge.s3].${k} (${String(b)}) - one store`
        )
      }
    }
  }
  const tbl = prov ?? cell
  const dep = docs.find((d) => d.kind === 'Deployment' && d.metadata?.name === 'of-host')
  const containers = dep?.spec?.template?.spec?.containers ?? []
  if (dep) {
    for (const [field, [envName, secretKey]] of Object.entries(R2_BINDING_ENV)) {
      if (tbl[field] !== envName) continue // name pinned (and reported) by s3Failures
      for (const cname of ['of-provider', 'cell-controller']) {
        const c = containers.find((x) => x?.name === cname)
        const e = (c?.env ?? []).find((x) => x?.name === envName)
        const ref = e?.valueFrom?.secretKeyRef
        if (!e) {
          out.push(
            `r2: Deployment of-host container ${cname} has no env ${envName} - ${field} would resolve to nothing`
          )
        } else if (e.value !== undefined || ref?.name !== 'of-secrets' || ref?.key !== secretKey) {
          out.push(
            `r2: container ${cname} env ${envName} must come from secretKeyRef of-secrets/${secretKey} (never inline, never the of-sql s3-* keys)`
          )
        }
      }
    }
  }
  const m = R2_CLUSTER_ENDPOINT.exec(String(tbl.endpoint ?? ''))
  const np = docs.find(
    (d) => d.kind === 'NetworkPolicy' && d.metadata?.name === 'of-host-data-egress'
  )
  if (m && !np) {
    out.push(
      'r2: [s3] endpoint is an in-cluster cleartext Service but NetworkPolicy of-host-data-egress is not rendered - refusing an unscoped cleartext store'
    )
  }
  if (m && np) {
    const [, , ns, port] = m
    const ok = (np.spec?.egress ?? []).some(
      (r) =>
        (r?.to ?? []).some(
          (t) =>
            t?.namespaceSelector?.matchLabels?.['kubernetes.io/metadata.name'] === ns && !t?.ipBlock
        ) && (r?.ports ?? []).some((p) => Number(p?.port) === Number(port))
    )
    if (!ok) {
      out.push(
        `r2: [s3] endpoint is in-cluster (namespace ${ns}, port ${port}) but NetworkPolicy of-host-data-egress has no rule admitting that namespace + port`
      )
    }
  }
  return out
}

/// Vectorize index storage is a THREE-way local-disk contract, like the
/// AE objstore but read-write on both sides: of-provider `[vectorize].dir`
/// owns the sqlite-vec index files (one DB per server-minted index) and
/// cell-controller `[storage_purge.vectorize].dir` deletes exactly those
/// files on a signed STORAGE_PURGE op. The cell reports the `vectorize`
/// BINDING capability unconditionally at this generation, so a missing
/// provider section does not stop deploys — every op just fails closed
/// VECTORIZE_UNAVAILABLE; and the control plane refuses index deletion
/// unless the cell reports both storagePurge and vectorizePurge, so a
/// missing purge section strands every index undeletable (409). The two
/// dirs must resolve through each container's volumeMounts to the SAME
/// volume and path — same string is not enough when the mounts differ —
/// and that volume must be a PVC: the index files are the sole copy of
/// tenant vector data with no upstream rebuild path, so an emptyDir (or
/// any non-PVC volume) silently loses every index on pod recreation.
/// Both mounts must be writable: the provider writes index files, the
/// purge executor deletes them. Both sections absent => the render
/// passes (storage backends stay opt-in in this gate) — but see
/// docs/kubernetes.md: at this cell generation that is a degraded cell
/// for vectorize, never a clean opt-out.
export function vectorizeFailures(rendered) {
  const out = []
  let docs
  try {
    docs = parseDocs(rendered)
  } catch {
    return out
  }
  const files = {}
  for (const d of docs.filter((x) => x.kind === 'ConfigMap')) {
    for (const [k, v] of Object.entries(d.data ?? {})) {
      if (k.endsWith('.toml')) {
        try {
          files[k] = parseToml(String(v))
        } catch {
          // malformed toml is already reported by configContractFailures
        }
      }
    }
  }
  const prov = files['of-provider.toml']?.vectorize
  const cell = files['cell-controller.toml']?.storage_purge?.vectorize
  if (!prov && !cell) return out
  if (prov && !cell) {
    out.push(
      'vectorize: of-provider.toml has [vectorize] but cell-controller.toml has no [storage_purge.vectorize] — indexes serve but the plane refuses every deletion (409) and purge ops can never run'
    )
  }
  if (cell && !prov) {
    out.push(
      'vectorize: cell-controller.toml has [storage_purge.vectorize] but of-provider.toml has no [vectorize] — purge backend wired with no vectorize data plane'
    )
  }
  if (!prov || !cell) return out
  const provDir = String(prov.dir ?? '')
  const cellDir = String(cell.dir ?? '')
  if (!provDir.startsWith('/') || !cellDir.startsWith('/')) {
    out.push(
      `vectorize: dirs must be absolute paths (provider ${JSON.stringify(provDir)}, cell ${JSON.stringify(cellDir)})`
    )
    return out
  }
  const dep = docs.find((d) => d.kind === 'Deployment' && d.metadata?.name === 'of-host')
  if (!dep) return out
  const spec = dep.spec?.template?.spec ?? {}
  const containers = spec.containers ?? []
  const mountsOf = (n) => containers.find((c) => c?.name === n)?.volumeMounts
  const p = resolveMount(mountsOf('of-provider'), provDir)
  const c = resolveMount(mountsOf('cell-controller'), cellDir)
  if (!p) {
    out.push(
      `vectorize: of-provider [vectorize].dir=${provDir} is not under any of-provider volumeMount — the store would land on the read-only container rootfs (startup failure)`
    )
  }
  if (!c) {
    out.push(
      `vectorize: cell-controller [storage_purge.vectorize].dir=${cellDir} is not under any cell-controller volumeMount — purges would run against the read-only container rootfs`
    )
  }
  if (!p || !c) return out
  if (p.volume !== c.volume || p.path !== c.path) {
    out.push(
      `vectorize: dirs are not the same directory — of-provider [vectorize].dir=${provDir} (${p.volume}:/${p.path}), cell-controller [storage_purge.vectorize].dir=${cellDir} (${c.volume}:/${c.path}) — purge would delete files the provider never writes`
    )
    return out
  }
  /** @type {Array<[string, NonNullable<typeof p>]>} */
  const vectorizeContainers = [
    ['of-provider', p],
    ['cell-controller', c],
  ]
  for (const [cname, r] of vectorizeContainers) {
    if (r.mount?.readOnly === true) {
      out.push(
        `vectorize: container ${cname} mounts ${r.volume} at ${r.mp} readOnly — index writes/purges mutate the store, a read-only mount is broken wiring`
      )
    }
  }
  const volume = (spec.volumes ?? []).find((v) => v.name === p.volume)
  if (volume && !volume.persistentVolumeClaim) {
    const kind = volume.emptyDir !== undefined ? 'an emptyDir' : 'a non-PVC volume'
    out.push(
      `vectorize: volume ${p.volume} is ${kind} — index files are the sole copy of tenant vector data (no rebuild path), so pod recreation would silently lose every index; use a PVC`
    )
  }
  return out
}

/// MIG-9: parse `a.b.c.d`/`v6` strings (+ `::ffff:`-mapped forms) to a
/// (bits, BigInt value) pair — the CIDR containment math below needs
/// both sides in the same family; a mapped v6 literal is canonicalized
/// to its v4 value so `10.0.0.1/32` still covers `::ffff:10.0.0.1`.
function parseIp(ip) {
  const text = String(ip ?? '').trim()
  if (/^\d+\.\d+\.\d+\.\d+$/.test(text)) {
    const parts = text.split('.').map(Number)
    if (parts.some((p) => p > 255)) return null
    return { bits: 32, value: parts.reduce((a, p) => (a << 8n) | BigInt(p), 0n) }
  }
  if (text.includes(':')) {
    // Expand `::` then join — a v6 is 8 groups of ≤4 hex.
    let t = text.toLowerCase()
    const mapped = t.match(/^(.*):(\d+\.\d+\.\d+\.\d+)$/)
    if (mapped) {
      const v4 = parseIp(mapped[2])
      if (!v4) return null
      const hex = v4.value.toString(16).padStart(8, '0')
      t = `${mapped[1]}:${hex.slice(0, 4)}:${hex.slice(4)}`
      // `::ffff:` prefix ⇒ this was a mapped address — canonicalize
      // the whole thing back to v4 so it can only ever match v4 CIDRs.
      if (
        t.startsWith('::ffff:') ||
        t === '0:0:0:0:0:ffff:' + hex.slice(0, 4) + ':' + hex.slice(4)
      ) {
        return v4
      }
    }
    const halves = t.split('::')
    if (halves.length > 2) return null
    const left = halves[0] ? halves[0].split(':') : []
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
    const groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
    if (groups.length !== 8) return null
    let v = 0n
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null
      v = (v << 16n) | BigInt(`0x${g}`)
    }
    return { bits: 128, value: v }
  }
  return null
}

/// MIG-9: `cidr ⊆ trusted` — same family and the trusted prefix covers
/// the cidr's base address. `except` entries are ignored deliberately:
/// the admitted SOURCE set is `cidr − except`, always ⊆ cidr itself.
function cidrContainedBy(cidr, trustedCidr) {
  const cm = String(cidr)
    .trim()
    .match(/^(.+)\/(\d+)$/)
  const tm = String(trustedCidr)
    .trim()
    .match(/^(.+)\/(\d+)$/)
  if (!cm || !tm) return false
  const c = parseIp(cm[1])
  const t = parseIp(tm[1])
  if (!c || !t || c.bits !== t.bits) return false
  const cp = BigInt(cm[2])
  const tp = BigInt(tm[2])
  if (tp > cp || cp > BigInt(c.bits)) return false
  const mask = ((1n << BigInt(t.bits)) - 1n) << (BigInt(t.bits) - tp)
  return (c.value & mask) === (t.value & mask)
}

/// MIG-9: an ipBlock is only a pinned proxy when it names exactly one
/// address — /32 (v4) or /128 (v6). A broader cidr (incl. 0.0.0.0/0 or
/// a whole pod CIDR) is never a pinned source. `except` entries, when
/// present, must be single addresses too (a broad except under a /32
/// is impossible, and a broad cidr+except pair is already refused).
function ipBlockIsSingleAddress(ipBlock) {
  const m = String(ipBlock?.cidr ?? '')
    .trim()
    .match(/^(.+)\/(\d+)$/)
  if (!m) return false
  const addr = parseIp(m[1])
  if (!addr) return false
  if (Number(m[2]) !== addr.bits) return false
  for (const ex of ipBlock.except ?? []) {
    const em = String(ex)
      .trim()
      .match(/^(.+)\/(\d+)$/)
    const ea = em && parseIp(em[1])
    if (!em || !ea || Number(em[2]) !== ea.bits) return false
  }
  return true
}

/// MIG-9: trusted TCP-peer CIDRs from the rendered of-host.toml —
/// `forwardedProtoTrusted` and `clientIp.trustedCidrs` are the two
/// peer-trust lists the ingress honors. When either list is nonempty,
/// ipBlock peers must stay inside their union (NP is authoritative on
/// disagreement — a source it admits but the toml does NOT trust is
/// drift, fail closed). Each entry keeps its field name so
/// reverse-containment failures say which trust list is too broad.
function ingressTrustState(docs) {
  const entries = []
  let requiresForwardedProtoTrusted = false
  let requiresClientIpTrusted = false
  for (const d of docs.filter((x) => x.kind === 'ConfigMap')) {
    for (const [k, v] of Object.entries(d.data ?? {})) {
      if (k !== 'of-host.toml') continue
      try {
        const toml = parseToml(String(v))
        const ingress = toml?.ingress ?? {}
        if (ingress.forwardedProto === 'trusted-proxy-header') {
          requiresForwardedProtoTrusted = true
        }
        if (['trusted-xff', 'cloudflare'].includes(ingress.clientIp?.mode)) {
          requiresClientIpTrusted = true
        }
        for (const c of ingress.forwardedProtoTrusted ?? []) {
          entries.push({ cidr: String(c), field: 'ingress.forwardedProtoTrusted' })
        }
        for (const c of ingress.clientIp?.trustedCidrs ?? []) {
          entries.push({ cidr: String(c), field: 'ingress.clientIp.trustedCidrs' })
        }
      } catch {
        // unparseable toml is configContractFailures' business — here
        // an unresolvable trust set simply admits nothing.
      }
    }
  }
  return { entries, requiresForwardedProtoTrusted, requiresClientIpTrusted }
}

/// True when a CIDR string names exactly one IP address.
function cidrIsSingleAddress(cidr) {
  return ipBlockIsSingleAddress({ cidr })
}

/// True when two CIDR strings name the same single-address network.
/// Comparison goes through parseIp rather than string equality so v6
/// canonicalization and IPv4-mapped forms cannot bypass containment.
function cidrSameAddress(a, b) {
  return cidrContainedBy(a, b) && cidrContainedBy(b, a)
}

/// True when a single-address ipBlock's admitted set still contains the
/// exact trusted address (a matching `except` would make it empty).
function ipBlockAdmitsExactAddress(ipBlock, cidr) {
  return (
    cidrSameAddress(ipBlock.cidr, cidr) &&
    !(ipBlock.except ?? []).some((ex) => cidrSameAddress(ex, cidr))
  )
}

/// MIG-8: tenant port :8080 must only be reachable from the front
/// proxy. Without a `from:` any pod in the cluster could hit :8080 and
/// forge the x-forwarded-* headers that trusted ingress modes honor.
/// Checked on parsed YAML only when the of-host policy renders —
/// policy-only fixtures and renders without the policy are other
/// checks' business. A Deployment of-host rendered with
/// NetworkPolicies but NOT the of-host one means an overlay deleted it
/// — fail closed.
/// The named policy must also ATTACH to the of-host pod (namespace +
/// podSelector matching the pod template labels + policyTypes covering
/// Ingress): a retargeted selector attaches to no pod and its rules
/// protect nothing, however valid they look.
/// MIG-9: ipBlock peers are allowed for hostNetwork proxies (pod
/// selectors never match host-network traffic) — each must be a single
/// /32 or /128 address inside the toml's trusted CIDR set. Reverse
/// containment also applies: every trusted CIDR must itself be a
/// single address exactly admitted by one of those ipBlocks, so a
/// whole pod CIDR can never become a trusted-proxy set.
export function tenantIngressNetpolFailures(rendered) {
  const out = []
  let docs
  try {
    docs = parseDocs(rendered)
  } catch {
    return out // unparsable text is reported by the other checks
  }
  const np = docs.find((d) => d.kind === 'NetworkPolicy' && d.metadata?.name === 'of-host')
  if (!np) {
    const hasHost = docs.some((d) => d.kind === 'Deployment' && d.metadata?.name === 'of-host')
    if (hasHost && docs.some((d) => d.kind === 'NetworkPolicy')) {
      out.push('NetworkPolicy of-host is missing')
    }
    return out
  }
  const attach = attachmentFailuresFor(np, hostPodContext(docs), 'Ingress')
  if (attach.length) return attach
  const covering = (np.spec?.ingress ?? []).filter((r) =>
    (r?.ports ?? []).some((p) => Number(p?.port) === 8080)
  )
  if (!covering.length) {
    out.push('NetworkPolicy of-host has no ingress rule covering tenant port 8080')
    return out
  }
  const trust = ingressTrustState(docs)
  const admittedProxyBlocks = []
  for (const r of covering) {
    const tag = 'NetworkPolicy of-host :8080 ingress'
    if (!Array.isArray(r.from) || !r.from.length) {
      out.push(
        `${tag} has no \`from:\` — every pod can reach tenants and forge trusted-proxy headers`
      )
      continue
    }
    // A proxy peer is a namespaceSelector+podSelector PAIR (one frontend
    // identity, overlay-retargetable) — or, MIG-9, a single-address
    // ipBlock for hostNetwork proxies whose traffic pod selectors can
    // never match (k3s Traefik hostNetwork DaemonSet arrives with the
    // node IP / flannel gateway as source). A bare podSelector =
    // openflare-system pods, a bare namespaceSelector = every pod in that
    // namespace, and a broad ipBlock = a whole CIDR — none of those is
    // a pinned proxy.
    for (const peer of r.from) {
      if (peer?.ipBlock) {
        const singleAddress = ipBlockIsSingleAddress(peer.ipBlock)
        if (singleAddress) admittedProxyBlocks.push(peer.ipBlock)
        if (!singleAddress) {
          out.push(
            `${tag} ipBlock must be a single address (/32 or /128, single-address except only) — ${JSON.stringify(peer.ipBlock)}`
          )
        } else if (
          trust.entries.length &&
          !trust.entries.some((t) => cidrContainedBy(peer.ipBlock.cidr, t.cidr))
        ) {
          out.push(
            `${tag} ipBlock ${peer.ipBlock.cidr} is outside the trusted CIDRs of of-host.toml (forwardedProtoTrusted ∪ clientIp.trustedCidrs) — NP/toml drift`
          )
        }
        continue
      }
      if (!peer?.namespaceSelector || !peer?.podSelector) {
        out.push(
          `${tag} \`from:\` peers must be namespaceSelector+podSelector pairs or single-address ipBlocks — no bare selectors or broad CIDRs`
        )
      }
    }
  }
  // Reverse containment: trusting a whole pod CIDR would let every pod
  // that can reach :8080 choose trusted-proxy headers, while a selector
  // peer cannot prove which dynamic pod IPs the static toml meant.
  // Trusted entries therefore must be single addresses exactly mirrored
  // by single-address ipBlock peers in the admission set.
  if (
    trust.requiresForwardedProtoTrusted &&
    !trust.entries.some((t) => t.field === 'ingress.forwardedProtoTrusted')
  ) {
    out.push(
      'of-host.toml enables trusted-proxy-header but carries no trusted ingress CIDRs in ingress.forwardedProtoTrusted'
    )
  }
  if (
    trust.requiresClientIpTrusted &&
    !trust.entries.some((t) => t.field === 'ingress.clientIp.trustedCidrs')
  ) {
    out.push(
      'of-host.toml enables client-IP trust but carries no trusted ingress CIDRs in ingress.clientIp.trustedCidrs'
    )
  }
  const seenTrusted = new Set()
  for (const { cidr, field } of trust.entries) {
    const key = `${field}\0${cidr}`
    if (seenTrusted.has(key)) continue
    seenTrusted.add(key)
    if (!cidrIsSingleAddress(cidr)) {
      out.push(
        `of-host.toml ${field} entry ${cidr} fails reverse containment — trusted ingress CIDRs must be single addresses (/32 or /128) exactly admitted by NetworkPolicy of-host :8080 ipBlock peers`
      )
    } else if (!admittedProxyBlocks.some((block) => ipBlockAdmitsExactAddress(block, cidr))) {
      out.push(
        `of-host.toml ${field} entry ${cidr} fails reverse containment — NetworkPolicy of-host :8080 has no exactly matching single-address ipBlock peer`
      )
    }
  }
  return out
}

/// A template placeholder that names one probe source: the operator
/// replaces the whole token with a real node/CNI-gateway address, so the
/// prefix length must already be a single address (/32 or /128).
const PROBE_SOURCE_PLACEHOLDER = /^REPLACE_ME[A-Z0-9_]*\/(?:32|128)$/

/// Probe-ingress scoping for the co-located cell-controller health
/// listener (of-host pod :9090). Kubernetes probes originate from the node,
/// not from a pod label, so the rule cannot use a pod/namespace selector —
/// but it must not be a bare `ports:` entry either: that admits EVERY pod in
/// the cluster to the listener that gates pod readiness (health/readiness and
/// convergence state, plus flooding it). Every peer must therefore be a
/// single-address ipBlock (/32 or /128): the node IPs and per-node CNI
/// gateway addresses. A template overlay may keep a REPLACE_ME…/32 token
/// until the operator fills it in; a deployable render must not. A rule
/// without `ports:` admits every port and is refused outright.
export function probeIngressNetpolFailures(rendered, { template = false } = {}) {
  const out = []
  let docs
  try {
    docs = parseDocs(rendered)
  } catch {
    return out // unparsable text is reported by the other checks
  }
  const np = docs.find((d) => d.kind === 'NetworkPolicy' && d.metadata?.name === 'of-host')
  if (!np) return out // a missing of-host policy is tenantIngressNetpolFailures' business
  const tag = 'NetworkPolicy of-host :9090 probe ingress'
  // Named ports resolve against the pod's container ports; `health` is the
  // cell-controller containerPort name, so a rule that names it covers 9090
  // exactly like the numeric form. `endPort` ranges (9xxx) also reach 9090
  // even when the range starts elsewhere — a rule is scoped or it is not,
  // whatever shape identifies it.
  const portResolution = selectedPodPortResolution(np, docs)
  const coversProbe = (p) => networkPolicyPortCoverage(p, 9090, portResolution) !== 'no'
  const covering = (np.spec?.ingress ?? []).filter(
    (r) => !Array.isArray(r?.ports) || !r.ports.length || r.ports.some(coversProbe)
  )
  if (!covering.length) {
    out.push(
      `${tag} is missing — kubelet probes to the cell-controller health port would be denied`
    )
    return out
  }
  for (const r of covering) {
    if (!Array.isArray(r?.ports)) {
      out.push(
        `${tag} rule has no \`ports:\` — every port is admitted from its sources (narrow it to 9090)`
      )
    } else if (!r.ports.length) {
      out.push(`${tag} rule has an empty \`ports:\` list`)
      continue
    }
    if (!Array.isArray(r?.from) || !r.from.length) {
      out.push(
        `${tag} has no \`from:\` — every pod can reach cell health/readiness state and flood readiness`
      )
      continue
    }
    for (const peer of r.from) {
      if (peer?.namespaceSelector || peer?.podSelector) {
        out.push(
          `${tag} admits a pod/namespace selector — probes come from the NODE, so selector peers are exactly the cluster-wide hole this rule must not leave`
        )
        continue
      }
      if (!peer?.ipBlock) {
        out.push(`${tag} \`from:\` peer is neither an ipBlock nor a pod/namespace selector`)
        continue
      }
      const cidr = String(peer.ipBlock.cidr ?? '').trim()
      if (PROBE_SOURCE_PLACEHOLDER.test(cidr)) {
        if (!template) {
          out.push(
            `${tag} placeholder ${cidr} survived the render — fill in every node/CNI-gateway address`
          )
        }
        continue
      }
      if (!ipBlockIsSingleAddress(peer.ipBlock)) {
        out.push(
          `${tag} ipBlock must be a single address (/32 or /128) — ${JSON.stringify(peer.ipBlock)}`
        )
      }
    }
  }
  return out
}

/// True when a CIDR/address text is an IPv4-mapped IPv6 (::ffff:0:0/96)
/// address — decided on the parsed 128-bit value, not on the spelling.
export function isIpv4MappedCidr(text) {
  const addr = String(text ?? '').split('/')[0]
  if (!addr.includes(':')) return false
  const ip = parseIp(addr)
  if (!ip) return false
  // parseIp canonicalizes dotted `::ffff:a.b.c.d` to a 32-bit value.
  return ip.bits === 32 || ip.value >> 32n === 0xffffn
}

/// Kubernetes IANA_SVC_NAME: ≤15 chars, [a-z0-9-], ≥1 letter, no
/// leading/trailing '-', no '--'. Rejected by the API server otherwise.
export function isIanaSvcName(name) {
  const s = String(name)
  return (
    s.length >= 1 &&
    s.length <= 15 &&
    /^[a-z0-9-]+$/.test(s) &&
    /[a-z]/.test(s) &&
    !s.startsWith('-') &&
    !s.endsWith('-') &&
    !s.includes('--')
  )
}

/// Kubernetes DNS-1123 label: ≤63 chars, [a-z0-9-], starts and ends
/// alphanumeric. This (NOT IANA_SVC_NAME) is what the apiserver
/// enforces on Service `spec.ports[].name`.
export function isDns1123Label(name) {
  const s = String(name)
  return s.length >= 1 && s.length <= 63 && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(s)
}

/// Port-name validity (apiserver rejects bad names at apply time),
/// mirroring the apiserver's per-field rules:
/// - workload containerPort `name` → IANA_SVC_NAME;
/// - Service port `name` → DNS-1123 label (≤63; a 16+ char Service
///   port name such as `controller-metrics` IS accepted);
/// - Service `targetPort` given as a string → IANA_SVC_NAME (it must
///   name a containerPort).
export function portNameFormatFailures(rendered) {
  const out = []
  let docs
  try {
    docs = parseDocs(rendered)
  } catch {
    return out
  }
  const check = (where, name) => {
    if (name === undefined || name === null) return
    if (!isIanaSvcName(name)) {
      out.push(
        `ports: ${where}: port name '${name}' is not a valid IANA_SVC_NAME (<=15 chars, [a-z0-9-], at least one letter, no leading/trailing/double '-')`
      )
    }
  }
  for (const w of docs.filter((d) => ['Deployment', 'StatefulSet', 'DaemonSet'].includes(d.kind))) {
    const spec = w.spec?.template?.spec ?? {}
    for (const c of [...(spec.initContainers ?? []), ...(spec.containers ?? [])]) {
      for (const p of c.ports ?? []) check(`${w.metadata?.name}/${c.name} containerPort`, p?.name)
    }
  }
  for (const svc of docs.filter((d) => d.kind === 'Service')) {
    for (const p of svc.spec?.ports ?? []) {
      const name = p?.name
      if (name !== undefined && name !== null && !isDns1123Label(name)) {
        out.push(
          `ports: Service ${svc.metadata?.name}: port name '${name}' is not a valid DNS-1123 label (<=63 chars, [a-z0-9-], alphanumeric start/end)`
        )
      }
      if (typeof p?.targetPort === 'string')
        check(`Service ${svc.metadata?.name} targetPort`, p.targetPort)
    }
  }
  return out
}

/// MIG-10: containerPort `name:` values must be unique within a pod —
/// kubectl apply warns on dupes and Service/probe name resolution
/// becomes ambiguous. Checked across containers + initContainers of
/// every rendered workload.
export function portNameFailures(rendered) {
  const out = []
  let docs
  try {
    docs = parseDocs(rendered)
  } catch {
    return out
  }
  for (const w of docs.filter((d) => ['Deployment', 'StatefulSet', 'DaemonSet'].includes(d.kind))) {
    const spec = w.spec?.template?.spec ?? {}
    const seen = new Map()
    for (const c of [...(spec.initContainers ?? []), ...(spec.containers ?? [])]) {
      for (const p of c.ports ?? []) {
        if (p?.name === undefined || p?.name === null) continue
        const key = String(p.name)
        const prev = seen.get(key)
        if (prev && prev.container !== c.name) {
          out.push(
            `ports: ${w.metadata?.name}: containerPort name '${key}' used by both '${prev.container}' and '${c.name}' — names must be unique within a pod`
          )
        } else if (prev && prev.port !== p.containerPort) {
          out.push(
            `ports: ${w.metadata?.name}: containerPort name '${key}' maps to both ${prev.port} and ${p.containerPort}`
          )
        }
        seen.set(key, { container: c.name, port: p.containerPort })
      }
    }
  }
  return out
}

/// Opt-in label the platform (or the operator) sets on CNPG pods that a
/// Hyperdrive `database` binding is allowed to dial. CNPG propagates it
/// from `spec.inheritedMetadata.labels`.
export const HYPERDRIVE_TARGET_LABEL = 'openflare.io/hyperdrive-target'
/// Dedicated data namespace the shipped policy scopes Hyperdrive CNPG
/// egress to. Overlays that run CNPG elsewhere patch the peer and this
/// check accepts any single explicitly named namespace.
export const HYPERDRIVE_DATA_NAMESPACE = 'of-data'

const isCnpgPodSelector = (selector) =>
  (selector?.matchExpressions ?? []).some(
    (e) => e?.key === 'cnpg.io/cluster' && e?.operator === 'Exists'
  )

/// A CNPG peer accepted as a Hyperdrive target: one explicit namespace,
/// the opt-in label, and a dedicated 5432-only rule.
const isCnpgPeer = (peer, ports) =>
  !peer?.ipBlock &&
  isCnpgPodSelector(peer?.podSelector) &&
  peer?.podSelector?.matchLabels?.[HYPERDRIVE_TARGET_LABEL] === 'true' &&
  typeof peer?.namespaceSelector?.matchLabels?.['kubernetes.io/metadata.name'] === 'string' &&
  peer.namespaceSelector.matchLabels['kubernetes.io/metadata.name'].length > 0 &&
  ports.size === 1 &&
  ports.has(5432)

/// Hyperdrive CNPG egress peers must be narrowed to one explicit data
/// namespace and to CNPG pods carrying the platform opt-in label. The
/// original rule used `namespaceSelector: {}`, which let the shared cell
/// pod dial every tenant's CNPG Postgres in every namespace — a tenant
/// Hyperdrive binding is not allowed to widen the pod at all.
export function hyperdriveEgressPeerFailures(rendered) {
  const out = []
  let docs
  try {
    docs = parseDocs(rendered)
  } catch {
    return out // unparsable text is reported by the other checks
  }
  const hostPolicies = docs.filter(
    (d) =>
      d.kind === 'NetworkPolicy' &&
      d.spec?.podSelector?.matchLabels?.['app.kubernetes.io/name'] === 'of-host'
  )
  for (const np of hostPolicies) {
    const tag = `NetworkPolicy ${np.metadata?.name}`
    for (const r of np.spec?.egress ?? []) {
      const ports = new Set((r.ports ?? []).map((p) => Number(p?.port)))
      if (!ports.has(5432) || !Array.isArray(r.to)) continue
      for (const peer of r.to) {
        if (peer?.ipBlock || !isCnpgPodSelector(peer?.podSelector)) continue
        const namespace = peer?.namespaceSelector?.matchLabels?.['kubernetes.io/metadata.name']
        if (!peer?.namespaceSelector || typeof namespace !== 'string' || !namespace) {
          out.push(
            `${tag} CNPG egress peer must select exactly one data namespace (namespaceSelector.matchLabels['kubernetes.io/metadata.name']) — an empty namespaceSelector admits every tenant's Postgres on TCP 5432`
          )
        }
        if (peer?.podSelector?.matchLabels?.[HYPERDRIVE_TARGET_LABEL] !== 'true') {
          out.push(
            `${tag} CNPG egress peer must select only pods labelled ${HYPERDRIVE_TARGET_LABEL}="true" (cnpg.io/cluster Exists alone admits every CNPG cluster in the namespace)`
          )
        }
        if (ports.size !== 1) {
          out.push(
            `${tag} CNPG egress peer must have its own TCP 5432-only egress rule (ports {${[...ports].join(',')}})`
          )
        }
      }
    }
  }
  return out
}

/// The optional database-side `of-hyperdrive-ingress` policy the platform
/// may apply per Hyperdrive binding. The narrowed egress peer above is the
/// deciding control; when an overlay ships this policy the gate pins its
/// shape: it may admit the cell's of-host pods (and CNPG's own peers), but
/// never an empty namespace selector or a bare 5432 port-only rule.
export function hyperdriveIngressNetpolFailures(rendered) {
  const out = []
  let docs
  try {
    docs = parseDocs(rendered)
  } catch {
    return out
  }
  const policy = docs.find(
    (d) => d.kind === 'NetworkPolicy' && d.metadata?.name === 'of-hyperdrive-ingress'
  )
  if (!policy) return out
  const tag = 'NetworkPolicy of-hyperdrive-ingress'
  const spec = policy.spec ?? {}
  // The database-side policy must live where the egress peer points.
  const targetNamespaces = new Set()
  for (const np of docs.filter(
    (d) =>
      d.kind === 'NetworkPolicy' &&
      d.spec?.podSelector?.matchLabels?.['app.kubernetes.io/name'] === 'of-host'
  )) {
    for (const r of np.spec?.egress ?? []) {
      const ports = new Set((r.ports ?? []).map((p) => Number(p?.port)))
      if (!ports.has(5432)) continue
      for (const peer of r.to ?? []) {
        if (!isCnpgPodSelector(peer?.podSelector)) continue
        const namespace = peer?.namespaceSelector?.matchLabels?.['kubernetes.io/metadata.name']
        if (typeof namespace === 'string' && namespace) targetNamespaces.add(namespace)
      }
    }
  }
  if (targetNamespaces.size && !targetNamespaces.has(policy.metadata?.namespace)) {
    out.push(
      `${tag} must live in the data namespace the egress peer targets (${[...targetNamespaces].join(', ')}), not '${policy.metadata?.namespace}'`
    )
  }
  if (!(spec.policyTypes ?? []).includes('Ingress')) {
    out.push(`${tag} must declare policyTypes: [Ingress]`)
  }
  if (!isCnpgPodSelector(spec.podSelector)) {
    out.push(`${tag} podSelector must select CNPG pods (cnpg.io/cluster Exists)`)
  }
  if (spec.podSelector?.matchLabels?.[HYPERDRIVE_TARGET_LABEL] !== 'true') {
    out.push(`${tag} podSelector must require ${HYPERDRIVE_TARGET_LABEL}="true"`)
  }
  let admitsHost = false
  for (const r of spec.ingress ?? []) {
    const ports = new Set((r.ports ?? []).map((p) => Number(p?.port)))
    if (!ports.size || !ports.has(5432)) continue
    if (!Array.isArray(r.from) || !r.from.length) {
      out.push(`${tag} ingress rule for TCP 5432 must not admit every source (no \`from:\`)`)
      continue
    }
    for (const peer of r.from) {
      if (peer?.ipBlock) {
        out.push(`${tag} ingress peer for TCP 5432 must not be an ipBlock`)
        continue
      }
      if (peer?.namespaceSelector) {
        const namespace = peer.namespaceSelector.matchLabels?.['kubernetes.io/metadata.name']
        if (typeof namespace !== 'string' || !namespace) {
          out.push(
            `${tag} cross-namespace ingress peer for TCP 5432 must name its namespace explicitly (an empty namespaceSelector admits every tenant)`
          )
        }
        if (peer.podSelector?.matchLabels?.['app.kubernetes.io/name'] === 'of-host') {
          if (namespace !== 'openflare-system') {
            out.push(
              `${tag} of-host peer must come from namespace openflare-system, not '${namespace}'`
            )
          }
          admitsHost = true
        }
        continue
      }
      if (!peer?.podSelector) {
        out.push(
          `${tag} ingress peer for TCP 5432 must carry a podSelector or an explicit namespaceSelector`
        )
        continue
      }
      if (peer.podSelector.matchLabels?.['app.kubernetes.io/name'] === 'of-host') {
        out.push(
          `${tag} of-host peer must be a namespaceSelector+podSelector pair (openflare-system/of-host)`
        )
        admitsHost = true
      }
    }
  }
  if (!admitsHost) {
    out.push(`${tag} has no ingress rule admitting openflare-system/of-host pods on TCP 5432`)
  }
  return out
}

/// MIG-10/MIG-14: tenant egress (tenant worker fetch() + raw-TCP
/// connect() via workerd outbound-network) needs TCP 43+80+443 to
/// PUBLIC space only — never an unrestricted (no `to:`) egress rule at
/// all (a port-only rule admits every destination), and the public
/// ipBlock's `except` list must cover every deny-range CIDR of
/// egress.rs (mirrored in contract/egress-deny-ranges.json: v4 +
/// v6 + embedded-IPv4 prefixes). Applies to every NetworkPolicy whose
/// podSelector selects of-host pods (namespace + full LabelSelector
/// semantics against the pod template labels, policyTypes covering
/// Egress). Fail closed: a named of-host/of-host-data-egress policy
/// that no longer selects the pod (or whose egress rules lost Egress
/// coverage in policyTypes) is a failure, not an empty pass, and a
/// rendered of-host Deployment with no selecting Egress policy at
/// all is a failure too.
export function tenantEgressNetpolFailures(rendered) {
  const out = []
  let docs
  try {
    docs = parseDocs(rendered)
  } catch {
    return out // unparsable text is reported by the other checks
  }
  const ctx = hostPodContext(docs)
  for (const name of ['of-host', 'of-host-data-egress']) {
    const p = docs.find((d) => d.kind === 'NetworkPolicy' && d.metadata?.name === name)
    if (!p) continue
    out.push(...attachmentFailuresFor(p, ctx, null))
    if (
      Array.isArray(p.spec?.egress) &&
      p.spec.egress.length > 0 &&
      !effectivePolicyTypes(p).includes('Egress')
    ) {
      out.push(
        `NetworkPolicy ${name} policyTypes [${effectivePolicyTypes(p).join(', ')}] does not cover Egress — its Egress rules are not attached to the of-host pod`
      )
    }
  }
  if (out.length) return out
  const hostPolicies = docs.filter(
    (d) =>
      d.kind === 'NetworkPolicy' &&
      Array.isArray(d.spec?.egress) &&
      d.spec.egress.length > 0 &&
      effectivePolicyTypes(d).includes('Egress') &&
      attachmentFailuresFor(d, ctx, null).length === 0
  )
  if (!hostPolicies.length) {
    if (ctx.dep) {
      out.push(
        `no Egress NetworkPolicy selects the of-host pod in namespace ${ctx.namespace} — tenant egress to private/cluster space is not policy-bounded (policy is not attached to the of-host pod)`
      )
    }
    return out
  }
  let fixture
  try {
    fixture = JSON.parse(
      readFileSync(
        new URL(
          resolve(process.env.OPENFLARE_DIR ?? '../openflare', 'contract/egress-deny-ranges.json'),
          import.meta.url
        ),
        'utf8'
      )
    )
  } catch (error) {
    // Fail closed: without the mirrored deny ranges there is nothing to
    // check the public ipBlock excepts against.
    out.push(
      `egress deny-range fixture unreadable (${error?.code ?? error}) — set OPENFLARE_DIR to the runtime checkout; the gate must not pass unreviewed`
    )
    return out
  }
  const needV4 = new Set(fixture.ipv4.map((r) => r.cidr))
  // The k8s API server rejects IPv4-mapped ipBlock excepts; that prefix
  // stays worker-side only (a v4-mapped connect() leaves as an IPv4
  // packet and is covered by the v4 except list).
  const needV6 = new Set(
    [...fixture.ipv6.map((r) => r.cidr), ...fixture.embeddedPrefixes].filter(
      (c) => !isIpv4MappedCidr(c)
    )
  )
  let publicPorts = new Set()
  for (const np of hostPolicies) {
    const tag = `NetworkPolicy ${np.metadata?.name}`
    for (const r of np.spec?.egress ?? []) {
      const ports = new Set((r.ports ?? []).map((p) => Number(p?.port)))
      const coversPublicPort = ports.has(43) || ports.has(80) || ports.has(443) || ports.size === 0
      // MIG-14: ANY egress rule without `to:` admits every destination
      // on its ports — pod-wide rules cannot tell tenant from platform
      // traffic, so a missing `to:` is forbidden outright, not only on
      // the public ports.
      if (!Array.isArray(r.to)) {
        out.push(
          `${tag} egress rule on ports {${[...ports].join(',')}} has no \`to:\` — tenant egress could reach private/cluster space (pod-wide rule cannot tell tenant from platform traffic)`
        )
      }
      // MIG-15: the tenant pg-wire TCP data plane (internalTcpTargets →
      // provider pgproxy → tenant gateway :5432) must never widen the pod
      // egress surface — TCP 5432 egress may ONLY reach the platform's
      // postgres-tenant-gateway pods or a scoped Hyperdrive CNPG target,
      // never another namespace/pod/segment. The CNPG peer shape is
      // validated in detail by hyperdriveEgressPeerFailures().
      if (ports.has(5432)) {
        const peers = r.to ?? []
        const isGatewayPeer = (p) =>
          p?.podSelector?.matchLabels?.['app.kubernetes.io/name'] === 'postgres-tenant-gateway'
        if (!peers.length || peers.some((p) => !isGatewayPeer(p) && !isCnpgPeer(p, ports))) {
          out.push(
            `${tag} egress rule on TCP 5432 must target only postgres-tenant-gateway pods or CNPG pods (cnpg.io/cluster Exists, 5432 only) — the pg-wire data plane may not reach other in-cluster segments`
          )
        }
      }
      for (const peer of r.to ?? []) {
        const ib = peer?.ipBlock
        if (!ib) continue
        if (ib.cidr === '0.0.0.0/0' || ib.cidr === '::/0') {
          if (!coversPublicPort) continue // public ipBlock on other ports is the backends' business
          const mapped = (ib.except ?? []).filter((c) => isIpv4MappedCidr(c))
          if (mapped.length) {
            out.push(
              `${tag} ipBlock ${ib.cidr} except lists IPv4-mapped prefixes (${mapped.join(', ')}) — the Kubernetes API server rejects them; the v4 except list already covers mapped destinations`
            )
          }
          const missing = [...(ib.cidr === '0.0.0.0/0' ? needV4 : needV6)].filter(
            (c) => !(ib.except ?? []).includes(c)
          )
          if (missing.length) {
            out.push(
              `${tag} public ipBlock ${ib.cidr} except misses deny CIDRs: ${missing.join(', ')}`
            )
          }
          for (const p of ports) publicPorts.add(p)
        }
      }
    }
  }
  for (const port of [43, 80, 443]) {
    if (!publicPorts.has(port)) {
      out.push(
        `of-host pod has no public ipBlock egress rule for TCP ${port} — tenant fetch()/connect() to the internet is denied (MIG-10/MIG-14 regression)`
      )
    }
  }
  return out
}

/// M4/L12: data-plane probe ingress outside the of-host :9090 rule that
/// `probeIngressNetpolFailures` owns. Kubelet health probes originate from
/// the node, so pod/namespace selectors can never match them — a probe rule
/// either ships bare (any source, the documented template default awaiting
/// the operator's node CIDR, e.g. of-sql :8082) or carries ipBlock scope. In
/// a deployable render a bare rule on a probe port (8082/9090) of any
/// NetworkPolicy is a fail-closed finding: the operator must scope it
/// consciously instead of applying an any-source rule by accident. of-host
/// rules that reach :9090 are skipped here so they are reported once, by the
/// stricter of-host check.
export function dataPlaneProbeIngressNetpolFailures(rendered, { template = false } = {}) {
  const out = []
  if (template) return out // the shipped overlay documents the bare default
  let docs
  try {
    docs = parseDocs(rendered)
  } catch {
    return out // unparsable text is reported by the other checks
  }
  for (const np of docs.filter((d) => d.kind === 'NetworkPolicy')) {
    const name = np.metadata?.name
    const tag = `NetworkPolicy ${name}`
    const portResolution = selectedPodPortResolution(np, docs)
    for (const r of np.spec?.ingress ?? []) {
      const coversProbePort = [8082, 9090].some((target) =>
        networkPolicyRuleMayCoverPort(r, target, portResolution)
      )
      if (!coversProbePort) continue
      if (name === 'of-host' && networkPolicyRuleMayCoverPort(r, 9090, portResolution)) continue
      if (!Array.isArray(r.from) || !r.from.length) {
        const rulePorts = Array.isArray(r?.ports) ? r.ports : []
        const portText = rulePorts.length
          ? rulePorts
              .map((p) => {
                if (p?.port === undefined || p?.port === null) return 'all'
                return p?.endPort === undefined || p?.endPort === null
                  ? String(p.port)
                  : `${String(p.port)}-${p.endPort}`
              })
              .join(',')
          : 'all'
        out.push(
          `${tag} probe ingress rule on ports {${portText}} has no \`from:\` — kubelet probes arrive from node IPs, so any pod can reach the health port; scope it with an ipBlock for the node/pod CIDR (docs/kubernetes.md "Probe ingress")`
        )
      }
      // A rule whose peers are only pod/namespace selectors is ordinary
      // pod-to-pod traffic on the same port (of-sql admits of-host on 8082),
      // not the probe rule, so it is not a finding.
    }
  }
  return out
}

/// of-sql hosts the shared D1 data plane, so :8082 must stay reachable
/// only from of-host pods. The former kubelet-probe rule carried no
/// `from:` and therefore admitted every pod in the cluster (an
/// arbitrary tenant pod could flood the global concurrency budget and
/// probe the auth surface). Kubelet probes now run as in-container exec
/// checks against loopback (deploy/k8s/base/of-sql.yaml); an overlay
/// that keeps httpGet/tcpSocket probes must instead scope :8082 with
/// single-address node ipBlocks. Checked on parsed YAML.
export function ofSqlDataPlaneNetpolFailures(rendered) {
  const out = []
  let docs
  try {
    docs = parseDocs(rendered)
  } catch {
    return out // unparsable text is reported by the other checks
  }
  const nameOf = (d) => d?.spec?.template?.metadata?.labels?.['app.kubernetes.io/name']
  const selectsOfSql = (np) => {
    const sel = np?.spec?.podSelector ?? {}
    const labels = sel.matchLabels ?? {}
    if (labels['app.kubernetes.io/name'] !== 'of-sql') return false
    // A matchExpressions selector can narrow the set but never widen it
    // beyond the name label; keep accepting it.
    return true
  }
  const sqlPolicies = docs.filter((d) => d.kind === 'NetworkPolicy' && selectsOfSql(d))
  const hasSql = docs.some(
    (d) => d.kind === 'Deployment' && (d.metadata?.name === 'of-sql' || nameOf(d) === 'of-sql')
  )
  if (hasSql && !sqlPolicies.length && docs.some((d) => d.kind === 'NetworkPolicy')) {
    out.push(
      'no NetworkPolicy selects of-sql pods — the shared D1 data plane :8082 is unreviewed and an arbitrary pod may reach it'
    )
  }

  const ofHostPeer = (peer, np) => {
    const labels = peer?.podSelector?.matchLabels ?? {}
    if (labels['app.kubernetes.io/name'] !== 'of-host') return false
    if (peer?.ipBlock) return false
    const ns = peer?.namespaceSelector
    if (ns === undefined) return true // same namespace as the policy
    const nsLabels = ns?.matchLabels ?? {}
    return (
      nsLabels['kubernetes.io/metadata.name'] === (np?.metadata?.namespace ?? 'openflare-system')
    )
  }
  const singleAddressPeer = (peer) => peer?.ipBlock && ipBlockIsSingleAddress(peer.ipBlock)

  let admitsHost = false
  let admitsNodeProbe = false
  for (const np of sqlPolicies) {
    const types = np.spec?.policyTypes ?? ['Ingress', 'Egress']
    if (!types.includes('Ingress')) continue
    const tag = `NetworkPolicy ${np.metadata?.name ?? '?'}`
    const portResolution = selectedPodPortResolution(np, docs)
    for (const r of np.spec?.ingress ?? []) {
      // An omitted or empty `ports:` matches every port, including the
      // data plane — never let it bypass the check.
      const coversData = networkPolicyRuleMayCoverPort(r, 8082, portResolution)
      if (!coversData) continue
      const certainlyCoversData = networkPolicyRuleCertainlyCoversPort(r, 8082, portResolution)
      if (!Array.isArray(r.from) || !r.from.length) {
        out.push(
          `${tag} admits :8082 without a \`from:\` — every pod in the cluster can reach the shared D1 data plane; keep :8082 of-host-only or use single-address node ipBlocks`
        )
        continue
      }
      for (const peer of r.from) {
        if (ofHostPeer(peer, np)) {
          if (certainlyCoversData) admitsHost = true
        } else if (singleAddressPeer(peer)) {
          if (certainlyCoversData) admitsNodeProbe = true
        } else {
          out.push(
            `${tag} :8082 ingress peer ${JSON.stringify(peer)} is neither an of-host pod nor a single-address ipBlock — an arbitrary pod could reach the shared D1 data plane`
          )
        }
      }
    }
  }
  if (sqlPolicies.length && !admitsHost) {
    out.push(
      'of-sql :8082 has no ingress rule allowing of-host pods — the D1 data plane would be unreachable'
    )
  }

  // A kubelet httpGet/tcpSocket probe arrives from the node, so it needs
  // a single-address node ipBlock on :8082. Only require one when such a
  // probe actually targets the data port; exec probes need no ingress.
  const sqlDeployments = docs.filter(
    (d) => d.kind === 'Deployment' && (d.metadata?.name === 'of-sql' || nameOf(d) === 'of-sql')
  )
  for (const dep of sqlDeployments) {
    for (const c of dep.spec?.template?.spec?.containers ?? []) {
      const ports = new Map((c.ports ?? []).map((p) => [String(p.name), Number(p.containerPort)]))
      for (const key of ['startupProbe', 'livenessProbe', 'readinessProbe']) {
        const probe = c[key]
        if (!probe) continue
        const net = probe.httpGet ?? probe.tcpSocket
        if (!net) continue
        const target = ports.get(String(net.port)) ?? Number(net.port)
        if (target !== 8082) continue
        const where = `Deployment of-sql container ${c.name} ${key}`
        if (!admitsNodeProbe) {
          out.push(
            `${where} uses kubelet network ingress to :8082 but NetworkPolicy of-sql has no single-address node ipBlock — use an in-container exec probe or scope the node IPs`
          )
        }
      }
    }
  }
  return out
}

/// SSRF-by-shape: the tenant public egress rules deny cluster space by
/// RANGE only (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, fc00::/7, ...).
/// A node whose address (or a pod CIDR) is public-shaped is outside every
/// one of those ranges, so the range-based `except` lists never exclude it
/// and tenant fetch()/connect() can reach node-hosted services on TCP
/// 43/80/443. The base `of-host` policy therefore carries a MANDATORY
/// kustomize patch point: annotation
/// `openflare.io/tenant-egress-cluster-cidrs` lists the cluster's node
/// addresses/CIDRs and pod CIDR (comma separated, IP or CIDR per entry).
/// This check requires the annotation in a deployable render and requires
/// every declared entry to be covered by the public ipBlock `except`
/// lists; a public-shaped entry that is missing is reported as such so the
/// operator sees that no private-range deny protects it.
export const TENANT_EGRESS_CLUSTER_CIDRS_ANNOTATION = 'openflare.io/tenant-egress-cluster-cidrs'

export function tenantEgressClusterCidrFailures(rendered, { template = false } = {}) {
  const out = []
  let docs
  try {
    docs = parseDocs(rendered)
  } catch {
    return out // unparsable text is reported by the other checks
  }
  const hostPolicies = docs.filter(
    (d) =>
      d.kind === 'NetworkPolicy' &&
      d.spec?.podSelector?.matchLabels?.['app.kubernetes.io/name'] === 'of-host'
  )
  if (!hostPolicies.length) return out // the egress check reports the missing policy
  const tag = 'NetworkPolicy of-host'

  const declared = new Map()
  for (const np of hostPolicies) {
    const value = np.metadata?.annotations?.[TENANT_EGRESS_CLUSTER_CIDRS_ANNOTATION]
    if (value !== undefined && value !== null) declared.set(String(value).trim(), np.metadata?.name)
  }
  if (!declared.size) {
    if (template) return out
    out.push(
      `${tag} has no ${TENANT_EGRESS_CLUSTER_CIDRS_ANNOTATION} annotation — the cluster's node addresses and pod CIDR are undeclared, so tenant egress to a public-shaped node address cannot be reviewed; patch the required overlay patch point (docs/kubernetes.md "Tenant egress and cluster addresses")`
    )
    return out
  }
  if (declared.size > 1) {
    out.push(
      `${tag} declares ${TENANT_EGRESS_CLUSTER_CIDRS_ANNOTATION} with conflicting values (${[...declared.values()].join(', ')}) — one cluster-network inventory per render`
    )
    return out
  }
  const declaration = [...declared.keys()][0]
  if (!declaration || /REPLACE_ME/.test(declaration)) {
    if (template) return out
    out.push(
      `${tag} ${TENANT_EGRESS_CLUSTER_CIDRS_ANNOTATION} still carries the placeholder — patch it with the real node addresses/CIDRs and pod CIDR before applying (docs/kubernetes.md "Tenant egress and cluster addresses")`
    )
    return out
  }

  // Every public tenant egress rule is an independent path to a node
  // address: one rule admitting the address is enough, so each must
  // exclude it on its own.
  const publicRules = []
  for (const np of hostPolicies) {
    for (const r of np.spec?.egress ?? []) {
      const ports = new Set((r.ports ?? []).map((p) => Number(p?.port)))
      if (ports.size && ![43, 80, 443].some((p) => ports.has(p))) continue
      for (const peer of r.to ?? []) {
        const ib = peer?.ipBlock
        if (ib?.cidr === '0.0.0.0/0' || ib?.cidr === '::/0') publicRules.push(ib)
      }
    }
  }
  if (!publicRules.length) return out // tenant public egress is the other check's business

  let fixture
  try {
    fixture = JSON.parse(
      readFileSync(
        new URL(
          resolve(process.env.OPENFLARE_DIR ?? '../openflare', 'contract/egress-deny-ranges.json'),
          import.meta.url
        ),
        'utf8'
      )
    )
  } catch (error) {
    // Fail closed: without the deny-range fixture the "public-shaped"
    // distinction cannot be made, so silence would hide the finding.
    out.push(
      `egress deny-range fixture unreadable (${error?.code ?? error}) — set OPENFLARE_DIR to the runtime checkout; tenant egress to node addresses is unreviewed`
    )
    return out
  }
  // A declared CIDR that is contained by ANY deny range is already cut
  // out of the public ipBlock — it is never tenant-reachable. Anything
  // else is exactly the finding this check exists for.
  const deniedRanges = [...fixture.ipv4, ...fixture.ipv6].map((r) => r.cidr)
  const containingDenyRange = (cidr) => deniedRanges.find((range) => cidrContainedBy(cidr, range))

  const seen = new Set()
  for (const raw of declaration
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    // Accept a bare address as a single-host CIDR (`/32` or `/128`).
    const entry = raw.includes('/') ? raw : `${raw}/${parseIp(raw)?.bits ?? 32}`
    const match = entry.match(/^(.+)\/(\d+)$/)
    const addr = match && parseIp(match[1])
    if (!match || !addr || Number(match[2]) > addr.bits) {
      out.push(
        `${tag} ${TENANT_EGRESS_CLUSTER_CIDRS_ANNOTATION} entry '${raw}' is not an IP/CIDR — list node addresses and the pod CIDR, one per comma-separated entry`
      )
      continue
    }
    const familyCidr = addr.bits === 32 ? '0.0.0.0/0' : '::/0'
    for (const ib of publicRules.filter((r) => r.cidr === familyCidr)) {
      if ((ib.except ?? []).some((ex) => cidrContainedBy(entry, ex))) continue
      const denyRange = containingDenyRange(entry)
      const shape = denyRange
        ? `inside the ${denyRange} deny range but that range is missing from the except list`
        : 'public-shaped (outside every private/reserved deny range)'
      const message = `${tag} ${TENANT_EGRESS_CLUSTER_CIDRS_ANNOTATION} entry ${entry} is ${shape} and missing from the ${ib.cidr} except list — tenant fetch()/connect() on TCP 43/80/443 can reach node/pod addresses; add it to 'except' in an overlay patch`
      if (!seen.has(message)) {
        seen.add(message)
        out.push(message)
      }
    }
  }
  return out
}

/// Posture assertions on the rendered YAML — returns failure strings.
/// `template` selects the placeholder-carrying template rules (see the
/// header); the default is the deployable rule set.
export function validateRendered(rendered, { template = false } = {}) {
  const failures = []
  if (template) {
    if (!/REPLACE_ME/.test(rendered)) {
      failures.push(
        'template overlay no longer carries REPLACE_ME placeholders (use a deployable check)'
      )
    }
    if (/OF_IMAGE_TAG|:latest/.test(rendered)) {
      failures.push('floating image tag survived the render')
    }
  } else if (/REPLACE_ME|OF_IMAGE_TAG|:latest/.test(rendered)) {
    failures.push('placeholder or floating image tag survived the render')
    // RV-R199: name WHERE each placeholder survived (ConfigMap data
    // key / resource), so the operator edits the right file.
    for (const loc of placeholderLocations(rendered)) {
      failures.push(`placeholder survived: ${loc}`)
    }
  }
  const digestRef = template ? TEMPLATE_DIGEST_REF : DIGEST_REF
  for (const m of rendered.matchAll(IMAGE_LINE)) {
    if (!digestRef.test(m[1])) {
      failures.push(`image is not pinned by sha256 digest (name@sha256:<64 hex>): ${m[1]}`)
    }
  }
  // RV-R25: the real Secret is created out-of-band; a rendered Secret
  // carrying stringData/data would be applied over the operator's one.
  // Split per YAML document so a ConfigMap's `data:` never matches.
  for (const docText of rendered.split(/^---\s*$/m)) {
    if (!/^kind:\s*Secret\s*$/m.test(docText)) continue
    if (/vpev_|vpes_|password\s*[:=]\s*\S+|bearer\s+\S+/i.test(docText)) {
      failures.push('plaintext credential material in rendered Secret')
    }
    if (/^(?:stringData|data):/m.test(docText)) {
      failures.push(
        'rendered Secret carries stringData/data — Secrets must be created out-of-band (secrets.example.yaml is not a resource)'
      )
    }
  }
  // The example overlay once shipped a concrete trust anchor
  // (keyId prod-2026-10). A rendered config still carrying it trusts a
  // published keypair, so any holder of that private key can forge signed
  // desired state. Reject it in every mode; operators must fill in a
  // freshly generated key.
  if (
    rendered.includes('prod-2026-10') ||
    rendered.includes('MCowBQYDK2VwAyEAO4cbNjsO7FQzisOvZshKKMa67lIim3ikig7RdntOAZM')
  ) {
    failures.push(
      'rendered config trusts the withdrawn example signing key (prod-2026-10) — generate a fresh keypair and replace trusted_keys'
    )
  }
  // Ingress must target ONLY the ingress port — no control/metrics/data.
  // Per Ingress document (RV-R199 review: not only the first one).
  if (
    docsOf(rendered).some(
      (d) => docKind(d) === 'Ingress' && /name: (control|metrics|data)\b/.test(d)
    )
  ) {
    failures.push('Ingress references an internal port')
  }
  failures.push(
    ...ingressBackendFailures(rendered),
    ...ingressTlsFailures(rendered),
    ...dataEgressFailures(rendered),
    ...s3Failures(rendered),
    ...workloadFailures(rendered),
    ...devConfigFailures(rendered),
    ...podSecurityFailures(rendered),
    ...fsGroupPolicyFailures(rendered),
    ...configContractFailures(rendered),
    ...desiredFenceFailures(rendered),
    ...kvrocksFailures(rendered),
    ...cachePurgeFailures(rendered),
    ...trafficAnalyticsFailures(rendered),
    ...cacheUpperFailures(rendered),
    ...aeObjstoreFailures(rendered),
    ...r2BindingFailures(rendered),
    ...vectorizeFailures(rendered),
    ...tenantIngressNetpolFailures(rendered),
    ...probeIngressNetpolFailures(rendered, { template }),
    ...tenantEgressNetpolFailures(rendered),
    ...dataPlaneProbeIngressNetpolFailures(rendered, { template }),
    ...ofSqlDataPlaneNetpolFailures(rendered),
    ...hyperdriveEgressPeerFailures(rendered),
    ...hyperdriveIngressNetpolFailures(rendered),
    ...tenantEgressClusterCidrFailures(rendered, { template }),
    ...networkPolicyAttachmentFailures(rendered),
    ...portNameFailures(rendered),
    ...portNameFormatFailures(rendered),
    ...durabilityFailures(rendered, { template })
  )
  return failures
}

export function main({
  argv = process.argv.slice(2),
  exec = execFileSync,
  fs = { existsSync, statSync },
  log = console.log,
  err = (m) => console.error(m),
} = {}) {
  const fail = (msg, code = 1) => {
    err(`error: ${msg}`)
    process.exitCode = code
    return { failed: true }
  }

  let template = false
  const positional = []
  for (const a of argv) {
    // `--name=value` — errors print `name` only; the value may be a
    // secret and is never echoed. No flag maps exist here (flags are
    // compared literally), so prototype-chain keys are a non-issue.
    const eq = a.indexOf('=')
    const name = eq === -1 ? a : a.slice(0, eq)
    if (name === '--help' || name === '-h') {
      if (eq !== -1) return fail(`unknown argument: ${name}\n${USAGE}`, 2)
      log(USAGE)
      return { help: true }
    }
    if (name === '--template' && eq === -1) {
      template = true
      continue
    }
    if (name.startsWith('-')) return fail(`unknown argument: ${name}\n${USAGE}`, 2)
    positional.push(a)
  }
  if (positional.length > 1) return fail(`expected at most one overlay dir\n${USAGE}`, 2)

  const dir = resolve(positional[0] ?? DEFAULT_OVERLAY)
  const stat = fs.existsSync(dir) ? fs.statSync(dir) : null
  if (!stat?.isDirectory?.()) {
    return fail(`not a kustomize overlay directory: ${dir}`, 2)
  }

  let rendered
  try {
    rendered = renderOverlay(dir, exec)
  } catch (e) {
    // One clean line — never a stack trace from a missing tool or a
    // failed render.
    return fail(e.message, 2)
  }

  const failures = validateRendered(rendered, { template })
  if (failures.length) {
    for (const f of failures) err(`FAIL: ${f}`)
    process.exitCode = 1
    return { failed: true }
  }
  log(
    template
      ? `OK: ${dir} template renders clean (placeholders intact, images digest-pinned, ingress = :8080 only)`
      : `OK: ${dir} renders clean (no placeholders, images digest-pinned, no plaintext creds, ingress = :8080 only)`
  )
  return { ok: true }
}

// realpath on both sides (same pattern as of-check-elf-arch.mjs): the
// literal `file://${argv[1]}` comparison mismatches whenever the operator
// invokes through a symlinked script path, a symlinked path component such
// as macOS /var -> /private/var, or a path with characters import.meta.url
// percent-encodes — and every mismatch used to skip main() while exiting 0,
// turning this security gate into a silent pass. A realpath failure throws,
// which exits non-zero: the gate fails closed either way.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main()
}
