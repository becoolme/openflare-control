# Release advisories

The release-advisory feed tells an installation that the version or image it
runs has a known security issue or an important operational note. It is
independent of release notes: an advisory can be published, corrected or
withdrawn without cutting a new release.

## Feed shape

The published document is a signed envelope:

```json
{
  "schemaVersion": 1,
  "algorithm": "ed25519",
  "keyId": "of-advisory-2026-01",
  "payload": {
    "schemaVersion": 1,
    "revision": 42,
    "issuedAt": "2026-12-07T00:00:00Z",
    "expiresAt": "2026-12-11T00:00:00Z",
    "advisories": []
  },
  "signature": "base64url-ed25519-signature"
}
```

The signature covers the canonical JSON of the envelope without `signature`
(keys sorted recursively, no insignificant whitespace). The implementation is
the shared [`packages/advisory-feed`](../../packages/advisory-feed) module, used
by both the plane and the updater.

`payload` fields:

| field           | meaning                                                         |
| --------------- | --------------------------------------------------------------- |
| `schemaVersion` | must be `1`.                                                    |
| `revision`      | positive integer. Clients persist the highest accepted value.   |
| `issuedAt`      | ISO timestamp. A feed issued too far in the future is rejected. |
| `expiresAt`     | ISO timestamp. Expired feeds are rejected.                      |
| `advisories`    | up to 1000 advisory objects.                                    |

Each advisory:

| field         | meaning                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------- |
| `id`          | stable id matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`; used for acknowledgements.          |
| `title`       | short headline, at most 200 characters.                                                     |
| `summary`     | plain-text description, at most 2000 characters.                                            |
| `severity`    | `info` \| `low` \| `medium` \| `high` \| `critical`.                                        |
| `announce`    | `none` \| `banner` \| `modal`. Separate from severity on purpose.                           |
| `affects`     | semver range (`>=0.9.0 <0.11.2`, `^0.10.0`, `~0.10`, `0.10.x`, `1.0.0 - 1.2.3`, `*`).       |
| `digests`     | optional sha256 image digests. When present they narrow the advisory to those builds (AND). |
| `fixedIn`     | optional semver release that fixes the issue.                                               |
| `remediation` | optional markdown rendered safely by the console.                                           |
| `url`         | optional https link to the full advisory.                                                   |
| `publishedAt` | optional ISO timestamp.                                                                     |

`severity` and `announce` are intentionally orthogonal: a `critical` issue can
ship with `announce: none` (visible only where advisories are listed) and an
`info` operational note can request a `banner` or `modal`.

### Version and digest matching

An advisory applies when the installed version satisfies `affects`. If
`digests` is also present, at least one installed image digest must match as
well. This targets one bad build of an otherwise-good version:

```json
{
  "id": "OF-2026-0002",
  "title": "Rebuild required for 0.11.2",
  "summary": "One published 0.11.2 image was built from a stale base layer.",
  "severity": "high",
  "announce": "banner",
  "affects": "0.11.2",
  "digests": ["sha256:..."],
  "fixedIn": "0.11.2"
}
```

## Client validation

Both the plane and the updater reject a feed when any of these checks fail:

- unknown `keyId` or a signature that does not verify against the bundled
  public key;
- `expiresAt` in the past;
- `expiresAt - issuedAt` longer than 14 days;
- the feed is older than the maximum accepted age (4 days by default),
  independent of what `expiresAt` claims. The feed is re-signed daily, so this
  tolerates three missed signing runs;
- `issuedAt` more than five minutes in the future;
- `revision` lower than the highest revision previously accepted;
- `revision` equal to the highest revision previously accepted but with a
  different payload. A changed document always needs a higher revision;
- every redirect target is credential-free HTTPS before the client follows it,
  and redirect chains are bounded.

When validation fails, the surface reports **advisory feed unavailable** and
carries on with normal operations. The previous revision floor is retained so
an attacker who can serve an old but correctly signed document cannot roll the
client back.

## Publishing

Advisory sources live in [`security/advisories`](../../security/advisories):
one JSON file per advisory, validated at signing time. The daily
[`.github/workflows/security-advisories.yml`](../../.github/workflows/security-advisories.yml)
job:

1. downloads the current `security-feed` asset to read its revision;
2. increments the revision;
3. builds the feed from the reviewed advisory files;
4. signs it with `OPENFLARE_ADVISORY_SIGNING_KEY`;
5. verifies the signature against the committed public key before publishing;
6. replaces `signed-advisories.json` on the `security-feed` release.

A missing signing key fails the job instead of publishing an unsigned or stale
feed. The job only runs on `refs/heads/main`, and its signing step runs in the
`security-advisories` GitHub environment. Maintainers must create that
environment, restrict its deployment branches to `main`, and store
`OPENFLARE_ADVISORY_SIGNING_KEY` as an environment secret (not a repository
secret) before the daily job can publish. A workflow run from any other branch
then neither starts the job nor sees the key.

### One-time key setup

```sh
openssl genpkey -algorithm ed25519 -out advisory-signing-key.pem
openssl pkey -in advisory-signing-key.pem -pubout -outform DER | base64
```

Store the private key as the `OPENFLARE_ADVISORY_SIGNING_KEY` secret of the
`security-advisories` environment. Add the printed public key to
[`security/advisory-keys.json`](../../security/advisory-keys.json) under a new
key id, and sign with that key id:

```sh
OPENFLARE_ADVISORY_SIGNING_KEY_FILE=advisory-signing-key.pem \
  node scripts/release/sign-advisories.mjs \
  --revision 1 \
  --key-id of-advisory-2027-01 \
  --out /tmp/signed-advisories.json
```

The signing script verifies the finished envelope against the public-key file
and refuses a key id whose file entry differs from the key bundled in the
plane/updater images. A key mix-up therefore fails CI rather than producing a
feed every client rejects.

### Rotating a key

1. Generate a new key pair and add the new public key to
   `security/advisory-keys.json` **alongside** the old key.
2. Release a plane/updater build that trusts both key ids.
3. Switch the CI secret to the new private key and publish at least one feed
   signed with the new key id.
4. After the supported upgrade window, remove the old key id.

Clients only trust keys embedded in their image. Keeping both keys during the
transition prevents a feed from becoming unverifiable before every installation
has upgraded.

## Surfaces

### Plane

`GET /api/v1/system/advisories` evaluates the current feed against
`OPENFLARE_VERSION` (or `OF_VERSION`) and optional `OPENFLARE_IMAGE_DIGESTS`
(a JSON object or comma-separated `sha256:` digests).

```json
{
  "data": {
    "status": "ok",
    "error": null,
    "feed": {
      "revision": 42,
      "issuedAt": "...",
      "expiresAt": "...",
      "fetchedAt": "...",
      "keyId": "..."
    },
    "installedVersion": "v0.11.1",
    "installedDigests": [],
    "advisories": []
  }
}
```

`status: "unavailable"` means the feed is missing, stale, expired or invalid;
`advisories` is empty in that case.

Advisory acknowledgement is per administrator and per advisory:

```sh
POST   /api/v1/system/advisories/<id>/dismiss
DELETE /api/v1/system/advisories/<id>/dismiss
```

The console shows `announce: banner` advisories inline and `announce: modal`
advisories in a dismissible dialog. Severity controls the visual tone; it never
blocks an operation.

Plane configuration:

| variable                           | default                                                      |
| ---------------------------------- | ------------------------------------------------------------ |
| `OPENFLARE_ADVISORY_FEED_URL`      | the published `security-feed` asset                          |
| `OPENFLARE_ADVISORY_PUBLIC_KEYS`   | bundled public keys (JSON object override for private feeds) |
| `OPENFLARE_VERSION` / `OF_VERSION` | release tag embedded in the image                            |
| `OPENFLARE_IMAGE_DIGESTS`          | none; enables digest-targeted advisories                     |
| `PLANE_ADVISORY_REFRESH_MS`        | `21600000` (6 hours)                                         |
| `PLANE_ADVISORY_FEED_ENABLED`      | `1`; set `0` to report the feed as disabled                  |

### Updater

The updater fetches the same feed into its state volume and includes the
evaluated advisories in `GET /v1/status` and `POST /v1/check`. Settings shows
them next to the upgrade action and highlights the `fixedIn` release when the
offered upgrade resolves the advisory. The updater uses the same
`OPENFLARE_ADVISORY_*` variables and `OPENFLARE_IMAGE_DIGESTS`.

### Digest availability

A container cannot read its own registry digest. Operators who want
digest-targeted advisories must provide `OPENFLARE_IMAGE_DIGESTS` (for example
from the deployment inventory) or rely on version-targeted advisories. This is
an honest limitation: an unavailable digest never fabricates a match.

## Failure behaviour

- A stale or invalid feed is neutral: the console says the feed is unavailable
  and the updater continues to check releases.
- The last accepted revision is retained, but expired advisories are not shown
  as current.
- An unreadable or corrupt updater state file or revision-floor record is
  fail-closed: the updater reports the feed as unavailable and refuses to
  replace that state, because the persisted revision floor is unknown. Repair
  the file with the correct revision floor, or remove `advisory-feed.json` and
  its sibling `advisory-feed.json.floors` records only as a deliberate
  re-bootstrap of the floor.
- A feed error never blocks an upgrade, a deploy or any other management
  operation.
