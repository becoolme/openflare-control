Wire fixtures copied from OpenFlare's `fixtures/of-wire/` (MIT, © 2026
becoolme). The Rust cell-controller and this TypeScript plane validate the
same JSON, so these files are the cross-language contract for `desired/ack`,
the periodic `cell-report`, the `CONTAINER_VOLUME_BACKUP` upload and restore
channels (`volume-backup-{start,complete}-body.json`, `volume-backup-ack-{done,failed}.json`,
`volume-restore-ack-{prepare,apply}-done.json`,
`volume-restore-ack-failed.json`, fed through the real
handlers in `apps/plane/src/volumeBackups.e2e.test.ts`), the container
migration preparation terminal acks (`migration-prepare-ack-{done,failed}.json`,
validated against the plane parsers in
`apps/plane/src/containerMigrationPrepare.unit.test.ts`), and the scoped Durable
Object pre-deploy relay (`do-pre-deploy-*.json`, validated against the plane
parsers in `apps/plane/src/doPreDeploy.unit.test.ts` and exercised through the
control-plane cell-operation boundary in `apps/plane/src/doPreDeploy.e2e.test.ts`).

`limits.json` and `capabilities.json` are the numeric bounds and
`AckCapabilities` wire names shared by both sides. Until OpenFlare publishes the
same files under `fixtures/of-wire/`, the gate derives them from
`snapshot-protocol/src/compute_desired.rs` and `cell-controller/src/ack.rs` at
the pinned revision. `runtimeContract.test.ts` maps every control constant and
capability bit onto them, so changing only one side fails CI.

`../../src/compatFlags.ts` is generated from the pinned runtime's workerd
compatibility snapshot. The same gate checks it because a runtime pin can move
the workerd release even when no wire fixture changes.

**The runtime owns this contract.** Do not edit these files locally. CI checks
out the exact OpenFlare commit in [`OPENFLARE_CONTRACT_REV`](../../../../OPENFLARE_CONTRACT_REV)
and runs:

```sh
OPENFLARE_DIR=openflare pnpm run check:openflare-contract
```

To bump the dependency, check out the intended OpenFlare revision and pull it:

```sh
OPENFLARE_DIR=../openflare pnpm run sync:openflare-contract
```

That updates the fixtures, the compatibility flags and the pin. The fixture
comparison is JSON-value based, so Prettier formatting here does not fight the
upstream layout.
