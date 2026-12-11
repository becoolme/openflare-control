# Domain Connect

Domain Connect lets a domain owner attach a custom hostname with one redirect to
their DNS provider instead of copying two DNS records. The console still shows
the manual TXT/CNAME table; the one-click button is an accelerator that appears
only when the domain's provider supports it.

```
console                     plane                         DNS provider
   |  GET .../domain-connect    |                                |
   |--------------------------->|  TXT _domainconnect.<zone>     |
   |                            |------------------------------->|
   |                            |  GET https://<endpoint>/v2/<zone>/settings
   |                            |------------------------------->|
   |                            |  GET .../providers/<id>/services/<id>
   |                            |------------------------------->|
   |  { supported, applyUrl }   |                                |
   |<---------------------------|                                |
   |  open signed apply URL ------------------------------------->|
   |                            |     user signs in and consents |
   |                            |     provider writes TXT/CNAME  |
```

The plane never receives or stores DNS credentials. It only discovers the
provider, checks that the service template is onboarded, and signs the apply
URL. The provider authenticates the domain owner and asks for consent before
writing anything.

## Enable it

Domain Connect is off unless a signing identity is configured. All values can be
read from a file instead of the environment by adding a `_FILE` suffix (for
example `PLANE_DOMAIN_CONNECT_PRIVATE_KEY_FILE`).

| Variable                                   | Required | Meaning                                                     |
| ------------------------------------------ | -------- | ----------------------------------------------------------- |
| `PLANE_DOMAIN_CONNECT_PRIVATE_KEY`         | yes      | PEM-encoded RSA private key, at least 2048 bits             |
| `PLANE_DOMAIN_CONNECT_PROVIDER_ID`         | yes      | Template provider id, e.g. `openflare.dev`                  |
| `PLANE_DOMAIN_CONNECT_SERVICE_ID`          | yes      | Template service id, e.g. `custom-domain`                   |
| `PLANE_DOMAIN_CONNECT_SYNC_PUB_KEY_DOMAIN` | yes      | Domain that publishes the public key TXT records            |
| `PLANE_DOMAIN_CONNECT_KEY_NAME`            | no       | TXT label under that domain, default `_dcpubkeyv1`          |
| `PLANE_DOMAIN_CONNECT_REDIRECT_URI`        | no       | HTTPS URL the provider returns the browser to after consent |

A partially configured identity fails at plane startup instead of producing
URLs providers reject. With no private key the endpoint answers
`{"supported": false, "reason": "not_configured"}` and the console shows no
button.

Setting `PLANE_DOMAIN_CONNECT_REDIRECT_URI` also requires adding a
`syncRedirectDomain` entry for that URL's domain to the template in
`contrib/domain-connect/` before it is submitted upstream. Providers reject a
`redirect_uri` whose domain the template does not list.

### Signing key

The repository helper generates the keypair and prints the TXT records to
publish:

```sh
node scripts/domain-connect-key.mjs generate --out ./domain-connect.pem \
  --key-name _dcpubkeyv1 --domain domainconnect.example.com
```

Publish **every** printed `p=<n>,a=RS256,d=...` record at
`_dcpubkeyv1.domainconnect.example.com`. The key is split because a DNS TXT
character-string is limited to 255 bytes; providers reassemble fragments by the
`p` index. Keep the private key outside git and outside images, and rotate it by
publishing a new key name and updating `PLANE_DOMAIN_CONNECT_KEY_NAME`, or by
replacing the records under the same name during a key rotation window.

The request signature covers the URL-encoded query string in the order it is
sent, excluding `key` and `sig`. `key` and `sig` are appended at the end because
Cloudflare requires `sig` to be the last parameter.

## Template onboarding

The service template lives in
[`contrib/domain-connect/openflare.dev.custom-domain.json`](../contrib/domain-connect/openflare.dev.custom-domain.json),
with submission notes in the same directory. It writes exactly the records the
manual flow asks for:

- `TXT _openflare.<host>` with the current verification token
- `CNAME <host>` pointing at the worker's managed hostname

Until a DNS provider onboards the template, discovery succeeds but the template
support check returns 404. The endpoint then answers
`template_not_supported` and the console keeps the manual instructions.

Self-hosted deployments need their own provider identity, template and key:
a template is tied to a `providerId` and `syncPubKeyDomain` that the deployment
controls. Leave the feature disabled when that is not the case; the manual flow
works everywhere.

## Discovery details

The standard discovery mechanism is a `TXT` record at `_domainconnect.<zone>`,
not the NS record: the NS name alone does not carry the provider's settings
endpoint. The plane walks from the custom hostname towards the registered domain
and accepts the first candidate whose settings endpoint responds, which also
handles explicitly delegated sub-zones. It never queries a bare TLD.

Provider-selected hosts are untrusted input. The outbound fetch is `https` only,
does not follow redirects, and vets the DNS answer at connect time through the
shared SSRF guard, so a `_domainconnect` record cannot point the plane at
loopback, link-local, cloud metadata or private addresses.

Each request has an absolute deadline as well as the byte cap, error bodies are
discarded without being read, and one offer consults at most four discovery
records within a ten-second budget. A wildcard `_domainconnect` record therefore
cannot turn one console request into a long chain of outbound calls.

Signing an apply URL does not prove ownership of the hostname. Anyone who can
attach a hostname to a worker or a standalone container can obtain a signed URL
for it, but nothing changes until the domain owner signs in at their DNS
provider and approves the records. This is the same trade-off other Domain
Connect service providers make.

Apex domains are not offered: the routing record is a CNAME, which the manual
guidance also restricts to subdomains. Use a subdomain such as `www`, or the
manual ALIAS/ANAME flow.

## API

`GET /api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/hostnames/{hostname}/domain-connect`

The same offer is available for a custom hostname attached to a standalone
container, scoped to the container's cell and team:

`GET /api/v1/cells/{cellId}/teams/{teamId}/containers/{name}/domains/{hostname}/domain-connect`

`GET /api/v1/cells/{cellId}/teams/{teamId}/containers/{name}/hostnames/{hostname}/domain-connect` (alias mirroring the worker route naming)

Returns:

```json
{
  "supported": true,
  "providerName": "Example DNS",
  "applyUrl": "https://connect.example/v2/domainTemplates/providers/...&key=...&sig=..."
}
```

or a normal 200 with `supported: false` and one of `not_configured`,
`no_domain_connect`, `no_synchronous_flow`, `template_not_supported`,
`apex_not_supported`, `no_cname_target`, `verification_expired` or
`unavailable`. These are not HTTP errors: the manual fallback is always valid.

## Current scope

- Workers and standalone containers. Both share the TXT verification and
  routing CNAME steps, so the same signed offer applies to either.
- Discovery results are not cached; each page view with a pending hostname
  performs the lookup again.
- The template must be merged upstream and onboarded by the provider before any
  provider returns support for it.
