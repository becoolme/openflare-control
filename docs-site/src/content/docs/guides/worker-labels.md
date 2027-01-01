---
title: Worker labels
description: Attach operator-defined key/value labels to Workers for grouping, scripts and ordered automation.
---

Worker labels are free-form metadata on a Worker record. Operators and out-of-process
controllers can use them to say that one Worker matters more than another, or that a
set of Workers belong together, without maintaining name lists that drift.

Labels are **plane-only metadata**. They are returned by the management API and shown
in the console, but they are never sent to cells and never change routing, deployments
or desired-state snapshots.

## Format

- A Worker has at most **32** labels.
- Keys use Kubernetes-style names: an optional `prefix/` followed by a name.
  - The prefix must be a lowercase DNS subdomain of at most 253 characters.
  - The name must match `[a-z0-9]([-a-z0-9_.]*[a-z0-9])?` and be at most 63 characters.
- Values are at most **63** characters. An empty value is allowed; non-empty values
  match `[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?`.
- The **`openflare.app/` prefix is reserved for the system**. Writes with keys under
  that prefix are rejected with `400`.

Examples of valid keys:

```text
tier
env
app.example.com/owner
team.example.com/tier
```

## Update labels

`PATCH /api/v1/workers/{workerId}/labels` updates the labels on one Worker. The
`workerId` is the Worker's `team:name` identifier. The endpoint requires
`workers:write`, is idempotent, and applies `set` and `remove` in one request:

```sh
curl -X PATCH "$PLANE/api/v1/workers/acme%3Ahello/labels" \
  -H "authorization: Bearer $TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "set": { "env": "prod", "app.example.com/tier": "critical" },
    "remove": ["legacy"]
  }'
```

Setting an existing key to the same value, or removing a key that is not present, is
a no-op. Invalid keys or values return `400` and the error message names the offending
key. The update is audited as `worker.labels.updated` with the complete `before` and
`after` label maps.

## Read and filter labels

Every Worker returned by `GET /api/v1/cells/{cellId}/workers`, the Worker detail
endpoint, and `GET /api/v1/identity/workers` carries a `labels` object.

List endpoints accept a repeatable `label=key=value` query filter. Repeated filters
combine with AND:

```sh
curl "$PLANE/api/v1/cells/$CELL/workers?teamId=acme&label=env=prod&label=app.example.com/tier=critical" \
  -H "authorization: Bearer $TOKEN"
```

## Console

The Worker detail page shows the current labels and lets you edit them in place.
