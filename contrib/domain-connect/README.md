# Domain Connect template

`openflare.dev.custom-domain.json` is the Domain Connect service template that
the plane references when it builds a one-click apply link. It writes the same
two records the console shows manually:

| Type  | Host         | Value                 |
| ----- | ------------ | --------------------- |
| TXT   | `_openflare` | `%verificationToken%` |
| CNAME | `@`          | `%cnameTarget%`       |

The template's `host` values are relative to the `host` apply parameter, so
applying `host=www` writes `_openflare.www.example.com` and `www.example.com`
for `domain=example.com`.

The file follows Domain Connect's `<providerId>.<serviceId>.json` naming rule.
It is **not active anywhere until a DNS provider onboards it**; until then the
plane reports `template_not_supported` (or `no_domain_connect`) and the console
keeps showing the manual instructions.

## Submitting

1. Fork <https://github.com/Domain-Connect/Templates> and add this file.
2. Run the upstream linter with the provider-specific rules, for example
   `dc-template-linter -cloudflare openflare.dev.custom-domain.json`.
3. Open the pull request. Community review usually takes weeks.
4. Ask the provider to onboard the merged template. Cloudflare, for example,
   asks for the template links, the `syncPubKeyDomain` hostname, a logo, and the
   default proxy status for `CNAME` records
   (`developers.cloudflare.com/dns/reference/domain-connect/`).

`syncBlock` is `false` because Cloudflare supports only the synchronous flow.
Do not remove `syncPubKeyDomain`: both Cloudflare and other providers reject an
unsigned apply request when it is present.

## Signing key

The template's `syncPubKeyDomain` is `domainconnect.openflare.dev`; the apply
URL names the TXT host through its `key` parameter (`_dcpubkeyv1` by default).
Generate the key with the repository helper:

```sh
node scripts/domain-connect-key.mjs generate --out ./domain-connect.pem \
  --key-name _dcpubkeyv1 --domain domainconnect.openflare.dev
```

Publish every `p=<n>,a=RS256,d=...` record the command prints as TXT records at
`_dcpubkeyv1.domainconnect.openflare.dev`, then configure the plane with the
matching private key. Keep the private key out of git and out of images.
