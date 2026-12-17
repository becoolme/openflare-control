# Release advisories

One JSON file per advisory. The daily signing workflow validates every file,
builds the feed, signs it with the CI-held Ed25519 key and publishes the
envelope to the `security-feed` release.

Copy `example.json.example` to `<id>.json`, replace every field and open a pull request.
The `id` is the stable identifier operators use to acknowledge the advisory.

Do not edit the signed feed by hand. See
[`docs/security/release-advisories.md`](../../docs/security/release-advisories.md)
for the schema, severity/announce guidance and key-rotation procedure.
