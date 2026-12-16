---
title: Deploy on k3s
description: Kubernetes (k3s) cell deployment exists as manifests plus an operator guide in the control-plane repository; the Docker install remains the supported production path.
---

:::caution[Support boundary]
Kubernetes manifests for a cell exist in the control-plane repository (`deploy/k8s`: a Kustomize base plus an example overlay) and are documented by the operator guide `docs/kubernetes.md` in that repository — placeholders to fill, the `scripts/of-k8s-check.mjs` render gate, networking and rollout/rollback. They are not yet a guided, supported user-facing install path like the Docker deployment: no CI lane executes tenant workers through the Kubernetes manifests (`e2e-kind` deploys only the plane/console into kind), so treat the manifests as a reviewable starting point whose wiring is gated, not as a proven turnkey install.
:::

Until a guided Kubernetes install ships, the supported production path is [Deploy with Docker](/docker/overview/).

## If you follow the manifest path anyway

Work through the in-repo operator guide (`docs/kubernetes.md` in the control-plane repository) in order. Before applying anything to a cluster:

1. Fill **every** placeholder in the example overlay (`deploy/k8s/overlays/example`) — key IDs, public keys, hostnames, storage class, and the four image **digests** (`name@sha256:…`; tag-only images are rejected by the gate below).
2. Run the render gate from the repository root:

   ```bash
   OPENFLARE_DIR=../openflare node scripts/of-k8s-check.mjs deploy/k8s/overlays/example
   ```

   You should see the gate pass with no residual-placeholder, tag-only-image, or networking findings. Any finding it prints is a hard stop: fix the overlay value it names and re-run before `kubectl apply`.
3. Only then apply the rendered overlay, following the guide's networking and rollout sections (including the cluster-CIDR annotation it calls out as required for real clusters).
