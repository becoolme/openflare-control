# acme.json parser fixtures

Test-only Traefik ACME stores. The certificates are self-signed test material
generated for these fixtures; they are not valid for any public name and must
never be used outside tests.

- `acme-v3.json` — modern resolver sections with `domain.main`/`domain.sans`.
- `acme-v2.json` — Traefik v1 top-level `DomainsCertificate` plus a resolver
  section using the legacy `Domains` array.
- `acme-invalid-entries.json` — key mismatch, expired leaf, leaf-only chain,
  missing material, declared-domain mismatch and invalid base64.
- `acme-malformed.json` — non-array certificate sections.
- `self-signed.json` — a single self-signed certificate, which is a complete
  one-element chain.

The leaf certificates are valid from 2020 to 2120; the expired fixture covers
2020–2021. Regenerate with OpenSSL if the fixture format needs to change, and
keep the private keys inside this directory only.
