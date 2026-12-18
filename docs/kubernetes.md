# Deploying a cell on Kubernetes

`deploy/k8s` is a Kustomize base plus an example overlay. One cell = one pod
containing `of-host`, `of-provider` and `cell-controller` (the controller
delivers desired state through a shared `/run/of` emptyDir, which cannot
cross pods by design), plus a `of-sql` stateful workload for D1.

## Placeholders

`deploy/k8s/overlays/example` lists every value you must fill:
`REPLACE_ME_KEY_ID`, `REPLACE_ME_PUBLIC_KEY` (from the plane's startup log),
`REPLACE_ME_CP_HOST`, `REPLACE_ME_CELL_ID`, `REPLACE_ME_ROUTE_BASE_DOMAIN`,
`REPLACE_ME_WILDCARD_TLS_SECRET`, `REPLACE_ME_STORAGE_CLASS`, S3/Kvrocks
endpoints, the four image digests, and the cluster-network annotation
`openflare.io/tenant-egress-cluster-cidrs` on the `of-host` NetworkPolicy
(`REPLACE_ME_CLUSTER_NODE_CIDRS`; see "Tenant egress and cluster addresses").

## Checks before apply

```sh
OPENFLARE_DIR=../openflare node scripts/of-k8s-check.mjs deploy/k8s/overlays/example
```

The gate renders the overlay and fails on: residual placeholders, tag-only
images, an ingress other than `:8080`, a missing egress allowlist, a
Kvrocks/S3 asymmetry between provider and cell-controller, a half-wired
cache purge or upper-tier pair, a half-wired or mis-mounted Vectorize store
(provider `[vectorize]` vs cell-controller `[storage_purge.vectorize]`),
trusted ingress CIDRs that are not exact single-address NetworkPolicy
`ipBlock` peers, a `of-sql` persistence backend without its egress rule, or a
Hyperdrive CNPG egress peer that is not scoped to one data namespace with the
target label.

The optional shared cache upper tier is the same switch as in the Docker
form: uncomment `[cacheUpper]` in the host config and set
`OF_CACHE_UPPER_URL` on the `of-host` container (default off, local-only
degradation). See the README's Workers Cache section.

## Vectorize storage

Vectorize indexes are sqlite-vec files (one DB per server-minted index,
`<dir>/<tenant>/<indexId>.vec.db`) written by `of-provider` and deleted by
the cell-controller's scoped STORAGE_PURGE executor. The base wires them
exactly like the Docker topologies:

- `[vectorize] dir = "/vectorize-data/store"` in `of-provider.toml` and the
  mirroring `[storage_purge.vectorize]` in `cell-controller.toml`. The purge
  section is load-bearing for lifecycle, not just cleanup: the control plane
  refuses index deletion (409) unless the cell reports both `storagePurge`
  and `vectorizePurge`, and those bits are only reported when this section
  built successfully.
- One dedicated PVC `of-vectorize-state` mounted read-write at
  `/vectorize-data` into both containers. PVC rather than `emptyDir` is a
  deliberate durability decision: the index files are the sole copy of
  tenant vector data — server-minted index ids have no upstream rebuild
  path — so pod recreation must not lose them. RWO suffices because the pod
  is single-replica with `Recreate`. The store deliberately does not share
  the host state volume (of-provider mounts that one read-only) nor the
  controller fence volume. 1Gi is a documentation default — on the order of
  100k+ maximum-dimension (1536) vectors before metadata/WAL overhead;
  patch `spec.resources` for real capacity planning.
- `of-init` provisions `/vectorize-data/store` at 0700 (uid 10001). The
  store would self-create at umask modes otherwise; the explicit provision
  keeps the Docker wiring's data-root convention. Vectorize needs no secret
  keys and no NetworkPolicy rule — the data path is tenant workerd →
  pod-local unix socket → provider → local files, no network at all.
- `components/local-path-perms` covers the new claim alongside the others.

Why wiring matters at this generation: the cell reports the `vectorize`
binding capability unconditionally (the pinned workerd ships the
vectorize-api shim), so the control plane admits VECTORIZE bindings to any
current cell. An overlay that drops the `[vectorize]` sections does not
opt out — it degrades: deploys land and every operation fails closed
`VECTORIZE_UNAVAILABLE` at runtime. The render gate therefore treats the
half-wired states as failures (one section without the other, dirs that do
not resolve through both containers' mounts to the same volume and path,
read-only or non-PVC store volumes) while the shipped base/example stay
wired by construction.

Coverage honesty: no CI lane executes tenant workers through the Kubernetes
manifests — `e2e-kind` deploys only the plane/console into kind
(`deploy/k8s/e2e/plane.yaml`), and `e2e-fullstack` runs the cell binaries
directly on the runner host. The exact-KNN, mutation-visibility,
provider-restart-persistence and purge-to-physical-deletion proofs live in
the Docker all-in-one lane (the vectorize verifier landed there with the
Docker wiring, #316), which exercises the same provider/controller binaries
and the same config keys. What the k8s lane proves is the wiring contract
itself: the rendered overlay passes `of-k8s-check`, including the vectorize
mount/dir/volume lockstep above. If a future lane ever applies the cell
overlay to a real cluster, the Docker verifier's scenario is the template
for what to assert.

## Networking

- Default-deny in the namespace; the tenant ingress rule admits only the front
  proxy (Traefik by default). The shipped websecure-only configuration fixes
  the forwarded scheme to https and keeps client-IP trust off, so no dynamic
  pod CIDR is trusted for proxy headers. If an overlay enables
  `trusted-proxy-header` or client-IP trust, use stable single addresses
  (hostNetwork node/gateway addresses) and mirror them exactly as `/32` or
  `/128` `ipBlock` peers in the policy; `of-k8s-check` enforces that reverse
  containment.
- Tenant egress is public-internet only (43/80/443) with every private,
  link-local, CGNAT and metadata range excluded; the same deny table exists in
  the runtime as a second layer.
- Public-shaped node addresses and pod CIDRs are outside those range deny
  lists. Declare them in the required overlay patch point described below, or
  the render gate refuses the overlay.
- Kvrocks/S3 live in `of-data` and monitoring in `of-monitoring` by
  default; patch the dedicated `of-host-data-egress` policy if yours differ.
- Hyperdrive `database` bindings may target a standalone CNPG cluster. The base
  admits only CNPG pods in the dedicated `of-data` namespace that carry the
  opt-in label `openflare.io/hyperdrive-target: "true"` (propagate it from the
  Cluster CR's `spec.inheritedMetadata.labels`), TCP 5432 only. A CNPG cluster
  in any other namespace, or in `of-data` without that label, is unreachable
  from the cell pod, so a tenant cannot point a Hyperdrive origin at another
  tenant's Postgres. `of-k8s-check` rejects an empty `namespaceSelector`, a
  missing target label, extra ports on that peer, and an `of-hyperdrive-ingress`
  policy (when rendered) that exposes 5432 to an unnamed namespace or omits the
  cell's `of-host` pods.
- The plane and the provider refuse single-label, `.svc`, `.cluster.local` and
  private Hyperdrive origins by default. An in-cluster CNPG target therefore
  also needs `OF_ALLOW_PRIVATE_PG_ORIGIN=1` on the plane and `of-provider`, and
  the label above. Overlays that run the data namespace under another name
  patch the CNPG peer in `networkpolicy.yaml`.
- Optional database-side admission: an `of-hyperdrive-ingress` NetworkPolicy in
  the data namespace narrows ingress on the opted-in CNPG pods. It is additive
  and only constrains anything in a default-deny namespace, so keep CNPG's own
  peers (replication inside the namespace, the operator namespace, and kubelet
  probe traffic on the instance-manager port) or the cluster will be cut off:

  ```yaml
  apiVersion: networking.k8s.io/v1
  kind: NetworkPolicy
  metadata:
    name: of-hyperdrive-ingress
    namespace: of-data
  spec:
    podSelector:
      matchLabels:
        openflare.io/hyperdrive-target: 'true'
      matchExpressions:
        - { key: cnpg.io/cluster, operator: Exists }
    policyTypes: ['Ingress']
    ingress:
      - from:
          - namespaceSelector:
              matchLabels:
                kubernetes.io/metadata.name: openflare-system
            podSelector:
              matchLabels:
                app.kubernetes.io/name: of-host
        ports:
          - { port: 5432, protocol: TCP }
      - from:
          - podSelector:
              matchExpressions:
                - { key: cnpg.io/cluster, operator: Exists }
        ports:
          - { port: 5432, protocol: TCP }
      - from:
          - namespaceSelector:
              matchLabels:
                kubernetes.io/metadata.name: cnpg-system
        ports:
          - { port: 8000, protocol: TCP }
          - { port: 5432, protocol: TCP }
      - ports:
          - { port: 8000, protocol: TCP }
  ```

  The bare `:8000` rule admits kubelet probes (which arrive from the node, not a
  pod); scope it with an `ipBlock` for the node CIDR where your CNI supports it.
  The same-namespace CNPG peer admits replication to every CNPG pod in the data
  namespace; narrow it to `cnpg.io/cluster: <name>` when the namespace holds
  clusters that must not reach each other.

### Tenant egress and cluster addresses

The tenant public egress rule denies cluster space by range only
(`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`, ...). A node
whose address — or a pod CIDR — is public-shaped falls outside every one of
those ranges, so the range-based `except` lists never exclude it and tenant
`fetch()`/`connect()` on TCP 43/80/443 can reach node-hosted services,
bypassing the private-range SSRF deny.

Every overlay that is applied to a real cluster must set the required
annotation on the `of-host` NetworkPolicy to the comma-separated node
addresses/CIDRs and pod CIDR of that cluster, **and** add the same entries to
both public `ipBlock` `except` lists. One patch does both:

```yaml
patches:
  - target: { kind: NetworkPolicy, name: of-host }
    patch: |
      - op: replace
        path: /metadata/annotations/openflare.io~1tenant-egress-cluster-cidrs
        value: "203.0.114.10/32,10.42.0.0/16"
      - op: add
        path: /spec/egress/1/to/0/ipBlock/except/-
        value: 203.0.114.10/32
```

(the public rule is `spec.egress[1]` in the base policy; adjust the index if
the overlay reorders rules. The second `ipBlock` peer in that rule is the
`::/0` list — add IPv6 node addresses there.)

`scripts/of-k8s-check.mjs` fails a deployable render when the annotation is
missing or still `REPLACE_ME_CLUSTER_NODE_CIDRS`, when an entry is not an
IP/CIDR, and when a declared entry is not covered by the public rules'
`except` lists. Public-shaped entries are called out as such, because the
private-range deny does not protect them. Private entries (for example the
default k3s pod CIDR `10.42.0.0/16`) are already covered by `10.0.0.0/8`, but
keep the inventory complete so the gate sees the whole cluster network.

## Images

Pushing a `v*` tag runs the `Release images` workflow, which publishes the
release train under that tag: the four cell images (`openflare-host`,
`openflare-provider`, `openflare-sql`, `openflare-cell-controller` — built
from the _pinned_ `OPENFLARE_CONTRACT_REV` openflare checkout, never main)
plus `openflare-plane`, `openflare-console` and the optional Docker
all-in-one `openflare-updater` and `openflare-container-agent` (the
Containers supervisor, only used with `--enable-containers`), all pushed to `ghcr.io/<owner>/`. The build
prints `IMAGE name@sha256:<digest>` lines that replace the `images:` block in
the overlay. Tags alone are rejected by the render gate — pin digests. The
compose deployment consumes the runtime images by tag (`OPENFLARE_IMAGE_TAG`,
defaulting to the current release); the packages must be public on ghcr for
anyone outside the org to pull them.

## Production cutover

See [`production-cutover.md`](./production-cutover.md) for the scale-to-zero,
image-pin and external-alerting checklist.

## Rollout and rollback

ConfigMaps are content-hashed, so changing a TOML restarts the pod. The
`of-secrets` Secret is out of band: rotate it and restart the deployments.
Rolling back a plane release means re-applying the previous overlay revision;
the cell immediately converges because the snapshot carries a monotonic
revision fence.

## Probe ingress, storage class and test-only manifests (#65)

- **Kubelet probes and NetworkPolicy (M4/L12).** The cell policy must admit
  kubelet probes, and probes originate from the node rather than from a pod
  label — a selector cannot express them. They still must not be admitted
  from every source.
  - `of-host:9090` (cell-controller health/readiness) is scoped in
    `deploy/k8s/base/networkpolicy.yaml` to single-address `ipBlock` peers:
    the node IPs and the per-node CNI gateway addresses. The base ships two
    `REPLACE_ME…/32` placeholders; every deployable overlay replaces them,
    and `scripts/of-k8s-check.mjs` rejects a bare rule, a broad CIDR, a
    pod/namespace selector, or a placeholder that survives a deployable
    render. A single node IP is not enough on a multi-node cluster: the pod
    is single-replica with a RWO PVC and can be rescheduled onto any node,
    and same-node probe traffic leaves through the node's CNI gateway
    (`ip route get <podIP>` names the source — for flannel that is the
    per-node `cni0`, `10.42.x.1`). List one entry per node, for both the
    node IP and the gateway:

    ```yaml
    - from:
        - ipBlock: { cidr: 192.0.2.10/32 } # node IP
        - ipBlock: { cidr: 10.42.1.1/32 } # that node's CNI gateway
      ports: [{ port: 9090, protocol: TCP }]
    ```

    Whether the CNI enforces NetworkPolicy on host/pod traffic varies (Calico
    does, several others do not), so this rule is the portable floor, not a
    guarantee: the health listener itself stays unauthenticated.

  - `of-sql:8082` does not need a node-sourced rule at all: its probes are
    in-container `exec` checks (`/bin/sh` + `grep` for the `:8082` LISTEN
    socket in `/proc/net/tcp`, the same check as the compose healthcheck;
    `deploy/k8s/base/of-sql.yaml`), so the shared D1 data port stays
    of-host-only and an arbitrary pod cannot reach it. If an overlay switches
    the of-sql probes back to `httpGet`/`tcpSocket`, scope the data port with
    single-address node ipBlocks — one `/32` or `/128` per node/control-plane
    address:

    ```yaml
    - from:
        - ipBlock: { cidr: 192.0.2.10/32 } # node/control-plane IP; repeat per node
      ports: [{ port: 8082, protocol: TCP }]
    ```

    Never use the pod CIDR here: tenant workloads live in it.
    `scripts/of-k8s-check.mjs` renders and validates the policy; a bare or
    broad `:8082` ingress peer fails the gate.

- **of-host startup observability (M7).** The metrics listener
  (`host-metrics`, :9494) binds _before_ the initial-snapshot wait, so
  `GET /metrics` answers during the startup race: a cell waiting for the
  controller is distinguishable from a crashed one, and scrapes start on
  the first second. The cell is still not Ready until desired arrives —
  pod readiness stays transitive through the controller's `/readyz`, and
  the k8s startup/liveness probes stay on the ingress socket (the serving
  check) with the 10-minute startup gate. The all-in-one healthcheck now
  requires the metrics socket in addition to the live workerd child.

- **Local-path storage (M6).** `components/local-path-perms` is an opt-in
  workaround for storage classes without `fsGroup` support (k3s local-path).
  It runs a root `chown` init container and therefore lowers the namespace to
  `baseline`. Prefer a storage class that honors `fsGroup` (Longhorn, EBS,
  CephFS, ...) and do not include the component there.

- **`deploy/k8s/e2e/plane.yaml` is test-only (L14).** It ships a committed
  `of/of` Postgres with no securityContext, resource limits or
  NetworkPolicy. Never use it outside the kind e2e.
