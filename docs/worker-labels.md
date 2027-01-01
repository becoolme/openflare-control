# Worker labels

Operators and out-of-process controllers can attach up to 32 key/value labels to a
Worker. Labels are plane-only metadata: they are returned by the management API and
shown in the console, but are never sent to cells and do not affect routing or
desired-state snapshots.

## Validation

- Keys are Kubernetes-style: an optional DNS-subdomain `prefix/` plus a lowercase name
  matching `[a-z0-9]([-a-z0-9_.]*[a-z0-9])?`, at most 63 characters for the name (the
  prefix is at most 253 characters).
- Values are at most 63 characters; non-empty values match
  `[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?`.
- The `openflare.app/` prefix is reserved for the system and writes using it are
  rejected with `400`. Invalid keys or values return `400` naming the offending key.

## API

`PATCH /api/v1/workers/{workerId}/labels` accepts `{ set?: {...}, remove?: [...] }`
where `workerId` is `team:name`. It is idempotent, requires `workers:write`, and is
audited as `worker.labels.updated` with the complete `before` and `after` maps.

Labels appear on every Worker returned by `GET /api/v1/cells/{cellId}/workers`, the
Worker detail endpoint, and `GET /api/v1/identity/workers`. List endpoints accept
repeatable `label=key=value` filters combined with AND.

See the user guide at `docs-site/src/content/docs/guides/worker-labels.md`.
