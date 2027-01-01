# openflare-build-cache

Pure build-cache policy for the OpenFlare image build pipeline. It implements
step 1 of [the build-cache design](../../docs/build-cache.md#15-implementation-sequence).

The package performs no I/O. A build runner supplies owners, build inputs,
secret values, environment settings and already collected filesystem stats, and
gets back ids, validation decisions and eviction plans. The image build runner
(`apps/build-runner`) consumes the identity derivation to locate the per-owner
worker slot and state directory it manages; filesystem layout, leases and
worker processes stay in the runner.

## Identity

```ts
import { deriveBuildCacheIdentity } from 'openflare-build-cache'

const identity = deriveBuildCacheIdentity(
  {
    owner: { teamId, projectId, environmentId, containerId },
    dockerfilePath: 'Dockerfile',
    target: null,
    platform: 'linux/amd64',
    buildArgs: { NODE_ENV: 'production' },
    strategy: { kind: 'dockerfile', version: 'dockerfile-v1' },
    builder: { buildkitVersion: 'v0.19.0', frontend: 'dockerfile.v0' },
  },
  runnerCacheKey,
  { NPM_TOKEN: secretValue }
)
```

- `cacheScope` is a public SHA-256 over the owner, Dockerfile path, target,
  platform, hashed non-secret build arguments, strategy and builder version.
  The commit SHA, ref, context digest and build id are deliberately absent.
- `buildArgsHash` is stored in metadata. Build-argument values are hashed and
  never serialized.
- `secretGeneration` is a keyed HMAC over the complete secret set, or `none`.
  Only the digest is stored; the runner key stays local.
- `storageId` combines the public scope and secret generation.

## Other helpers

| Function                      | Purpose                                                                   |
| ----------------------------- | ------------------------------------------------------------------------- |
| `parseBuildCacheConfig`       | Parse `BUILD_CACHE_*` settings and derive the hard cap and target.        |
| `validateBuildCacheMetadata`  | Attach, cold or quarantine metadata before a state directory is reused.   |
| `accountBuildCacheSize`       | Sum allocated bytes with hardlink deduplication; flag unmeasurable state. |
| `planBuildCacheEviction`      | TTL, per-owner ceiling and LRU plan that never selects protected state.   |
| `validateCacheDeletionTarget` | Accept exactly one hex storage id under `<cacheRoot>/state`.              |
| `findGlobalPruneCommands`     | Static guard used by the no-prune source scan.                            |

## Tests

```sh
pnpm --filter openflare-build-cache test
```
