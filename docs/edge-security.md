# HTTP edge security

An instance administrator opens **Security** to manage one team's policies.
**Workers / Security** and **Apps / Security** show inherited rules read-only
and restrict new rules to that resource. A domain's Security link preselects
its hostname. Public R2 buckets appear under their bucket name in the team
resource picker. An App can select a named HTTP port instead of a hostname.

## Rollout

Upgrade the plane to understand the optional edgeSecurity ACK bit, then
upgrade of-host on every pod before upgrading cell-controller. Verify the
cell reports edgeSecurity before publishing rules. Empty policies keep the
old snapshot shape. An enabled rule for an unsupported cell rejects the
change. Disable affected rules and confirm propagation before downgrading.

The plane signs a new compute.desired revision for each affected cell.
Publication acknowledges a database commit. Check cell ACKs before assuming
all hosts have applied it. No workload deployment is needed. Changes use
the team's revision to reject stale writes. Configuration audits use
security.policy.update with the new revision, exact added/removed/updated
counts and bounded samples of changed rule and list IDs. `omittedCount` says
how many IDs did not fit in a sample. Rule audits also carry a bounded rule
order indicator with moved rule IDs and positions (`movedTotal` is exact).
Rule conditions and list networks are not copied into audit details.

## Example

1. Open an App's **Security** tab and select **Rate limiting**.
2. Choose **Login attempts**. Check that POST /login matches the app.
3. Set the sustained request rate and burst capacity. Publish in simulation
   mode, send test traffic, and refresh **Events** after a collection cycle.
4. Clear **Simulate** and publish to enforce. Disable the rule to roll back.

The built-in templates are editable examples, not complete sensitive-file
protection. Their path conditions match the raw request path and query as
received by of-host: no percent-decoding, dot-segment resolution or case
folding is applied. The Sensitive files template covers only the literal raw
paths `/.env`, `/.git` and `/.git/` descendants; the Admin paths template
covers only literal `/admin` and `/admin/` descendants. Encoded or normalized
variants such as `/%2eenv`, `/%2egit/config`, `/admin/../admin` or duplicate
slashes are not covered. If an upstream decodes or normalizes paths before
routing, it can serve the same resource without matching these raw rules.
Review the exact paths your upstream serves and its decoding behavior before
enforcing any template, and do not rely on them as complete protection. When
the runtime matcher gains canonical normalization, update the templates, tests
and these documents together so both repositories state one matching
contract.

## Matching and limits

- Team rules apply to new resources automatically. Resource IDs include
  all their hostnames, including managed names. A hostname filter belongs
  to its resource. An unrelated resource claiming that host does not inherit
  the former owner's resource rule. Remove obsolete rules before reusing IDs.
- A group requires every condition. Any matching group qualifies. No groups
  matches all requests in scope. Match paths and queries as received by
  of-host, without URL decoding, dot-segment normalization, duplicate-slash
  collapsing or case folding, and without upstream rewrites. For example,
  exact `/admin` does not match `/%61dmin`, `/admin/../admin` or `/admin//`,
  and exact `/.env` does not match `/%2eenv` or `/.git/../.env`. An upstream
  that percent-decodes or resolves dot segments before routing can serve the
  same resource from an encoded or normalized request that the raw rule does
  not block. Write rules against the raw spellings your clients send and
  upstream receives, and use upstream-side controls for decoded paths when
  available. Header names are case-insensitive. String comparisons are
  case-sensitive. Use uppercase two-letter country codes and decimal ASNs.
  Use Unknown or missing to match unavailable data explicitly. Negative
  comparisons exclude unknowns.
- Client identity uses the configured trusted proxy policy. The existing
  merged GeoIP database fills missing country and ASN data. Verify the
  proxy configuration and database on each node. A missing client identity
  shares one anonymous bucket per rule and resource.
- Block returns 403 before rate limiting. Log continues. A token bucket
  refills at rate / period per second up to burst capacity. Each matching
  rule counts independently per node, resource and client IP. Hostnames
  share a resource rule's quota. An exhausted bucket returns 429. Simulation
  records would-be denials without enforcing them. A terminal decision
  stops evaluation. Counters reset on host restart or capacity eviction
  (10,000 per team and 100,000 per host).
- Only HTTP ingress through of-host is covered, including cache hits and
  WebSocket handshakes. Existing preview authorization still applies.
  Public TCP, upgraded frames, internal calls and Worker RATELIMIT
  bindings are outside this policy. There is no signature engine or
  request body inspection.

## Events and data

Events use the authenticated traffic collector. Enable traffic analytics
collection for this feature. Each host buffers up to 512 matching samples
per collection interval. Samples can be lost during outages or overflow.
The UI filters the most recent 200 team samples. The retention job prunes
samples after seven days. Samples omit client IP, paths, headers, query
strings and bodies. Rule definitions are stored in configuration and signed
snapshots. Never put secrets in conditions.

The admin endpoint is GET or PUT /api/v1/teams/{teamId}/edge-security.
PUT replaces rules and lists together and requires the current revision.
Rule and list IDs must be distinct. Remove references before deleting a
list. A team supports 100 rules, 32 lists, 512 entries per list, eight
groups per rule and eight conditions per group within a 128 KiB request.

## Cross-repository regression test

Set DATABASE_URL to an isolated PostgreSQL test database and OPENFLARE_RUNTIME_DIR
to the matching runtime checkout. Install the workspace dependencies and Playwright
Chromium, then run the following from the control repository.

```sh
pnpm --filter openflare-control build
bash scripts/e2e-edge-security.sh
```

Chromium edits a Worker policy through the console and manages a team IP list.
The test passes signed publications to the runtime integration suite, which
checks HTTP responses against a test Worker for simulation, blocking, rate
limiting and policy removal. This test does not require a live cluster.
