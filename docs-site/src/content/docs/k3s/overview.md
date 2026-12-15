---
title: Deploy on k3s
description: Kubernetes (k3s) cell deployment exists as manifests plus an operator guide in the control-plane repository; the Docker install remains the supported production path.
---

:::caution[Support boundary]
Kubernetes manifests for a cell exist in the control-plane repository (`deploy/k8s`: a Kustomize base plus an example overlay) and are documented by the operator guide `docs/kubernetes.md` in that repository — placeholders to fill, the `scripts/of-k8s-check.mjs` render gate, networking and rollout/rollback. They are not yet a guided, supported user-facing install path like the Docker deployment: no CI lane executes tenant workers through the Kubernetes manifests (`e2e-kind` deploys only the plane/console into kind), so treat the manifests as a reviewable starting point whose wiring is gated, not as a proven turnkey install.
:::

Until a guided Kubernetes install ships, the supported production path is [Deploy with Docker](/docker/overview/).
