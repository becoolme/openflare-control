# Previous-release upgrade fixtures

The upgrade e2e replays a published release and then upgrades it to another
published release. To keep a replay independent of the current branch, every
stable and rc release publishes a frozen fixture next to its image digest
evidence:

```text
upgrade-fixture.json
upgrade-fixture.json.sigstore.json
```

The fixture is produced by `scripts/upgrade/fixture.mjs` from the exact tagged
checkout. It contains:

- `compose`: the rendered all-in-one compose model and its sha256;
- `requirements`: the release's `apps/updater/release-requirements.json` and
  its sha256;
- `imageDigests`: the release-published digest record and its sha256;
- `envTemplate`: a deterministic env template with every required,
  updater-generated and interpolated key. Secret and deployment-specific values are explicit
  placeholders (`__SECRET__`, `__CONFIG_ROOT__`, `__BASE_DOMAIN__`, ...), never
  real secrets.

`scripts/e2e-upgrade.mjs` materializes the template into a throwaway config
root and records the expected image digests from the fixture. The fixture is
data only; the e2e still drives the real updater, real images and the public
management API.

Older releases that predate fixture publication are still replayable: the e2e
falls back to the tagged git checkout plus the release's `image-digests.txt`
asset. Fixtures are an accelerator and a durable record, not a requirement for
the first release after this feature lands.

Run the suite locally with real Docker:

```sh
node scripts/e2e-upgrade.mjs --baseline <previous-tag> --candidate <candidate-tag>
node scripts/e2e-upgrade.mjs --baseline <oldest-tag> --via <intermediate-tag> --candidate <candidate-tag>
```

The nightly workflow is `.github/workflows/upgrade-e2e.yml`; it picks the
newest stable release as the candidate and the two previous stable releases as
baselines. Besides the direct baseline legs, it runs a long-hop leg from the
oldest baseline through the intermediate release to the candidate, so upgrade
state accumulated by a long-lived install is exercised rather than only fresh
short-hop installs. That leg also passes `--state-diff`: after the upgrade it
renders a fresh install of the candidate and fails on any env key, config-root
file, mode, group, rendered config, volume ownership or compose model drift
outside the database (see `scripts/upgrade/state-diff.mjs`). Intermediate hops replay the updater's durable job engine
because present-day admission correctly refuses targets that are no longer the
newest published train. Every successful hop waits for the detached updater
self-refresh to verify before the next hop starts; the final hop still starts
through the updater HTTP API. Only published, non-draft, non-prerelease GitHub
releases that carry `image-digests.txt` count: a git tag whose release was never published is not a
candidate or a baseline. After a `Release images` run the workflow uses that
run's tag as the candidate, and skips runs for rc tags or branch builds.
