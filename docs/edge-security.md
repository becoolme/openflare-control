# HTTP edge security

An instance administrator opens **Security** to manage one team's policies.
**Workers / Security** and **Apps / Security** show inherited rules read-only
and restrict new rules to that resource. A domain's Security link preselects
its hostname. Public R2 buckets appear under their bucket name in the team
resource picker. An App can select a named HTTP port instead of a hostname.

## Rollout

Upgrade the plane and apply the schema (including plane_security_counts), then
upgrade of-host on every pod before upgrading cell-controller. Verify the
cell reports edgeSecurity before publishing rules. Empty policies keep the
old snapshot shape. An enabled rule for an unsupported cell rejects the
change. Priority, Skip, countBy and mitigationSeconds require edgeSecurityV2
on every affected cell. The console omits default settings to keep basic
policies compatible with v1. Analytics starts when upgraded hosts send counts.
Disable affected rules and confirm propagation before downgrading.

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
3. Set the rate, burst, count key and mitigation duration. Publish in simulation
   mode, send test traffic, and refresh **Events** after a collection cycle.
4. Clear **Simulate** and publish to enforce. Disable the rule to roll back.

The built-in templates are editable examples. The sensitive-file template
covers /.env, /.git and /.git/ descendants. Review the paths your upstream
actually serves before enforcing any template.

## Rule order and exceptions

Firewall rules run first, then rate limits. Each phase runs in ascending
priority order (0 to 10000, default 1000). Ties keep the stored array order.
A block stops processing even if a rate limit has a lower number.

Create a **Skip** rule with a condition and select the later rules to bypass.
For example, match the office IP list and select only the login rate limit.
Other protections still run. Targets must belong to the same resource scope.
A Worker or App exception cannot bypass a team rule. A team exception can
target team rules. Skip cannot target another Skip. Disabled targets have
no effect. Remove references before deleting or moving a target ahead of
its exception. Simulated Skip records the match and enforces all targets.

## Matching and limits

- Team rules apply to new resources automatically. Resource IDs include
  all their hostnames, including managed names. A hostname filter belongs
  to its resource. An unrelated resource claiming that host does not inherit
  the former owner's resource rule. Remove obsolete rules before reusing IDs.
- A group requires every condition. Any matching group qualifies. No groups
  matches all requests in scope. Match paths and queries as received by
  of-host, without URL decoding or upstream rewrites. Header names are
  case-insensitive. String comparisons are case-sensitive. Use uppercase
  two-letter country codes and decimal ASNs. Use Unknown or missing to
  match unavailable data explicitly. Negative comparisons exclude unknowns.
- Client identity uses the configured trusted proxy policy. The existing
  merged GeoIP database fills missing country and ASN data. Verify the
  proxy configuration and database on each node. A missing client identity
  shares one anonymous bucket per rule and resource.
- Block returns 403 before rate limiting. Log continues. A token bucket
  refills at rate / period per second up to burst capacity. Each matching
  rule counts independently per node and resource. The default key is IP.
  Choose IP + host, IP + path or IP + host + path to split the quota. Paths
  exclude query strings. An exhausted bucket returns 429. Mitigation of 0
  resumes on refill. A duration of 1 to 86400 seconds starts a fixed penalty
  on the first denied request. It ends with a full burst even if requests
  continued during the penalty. Simulation
  records would-be denials without enforcing them. A terminal decision
  stops evaluation. Counters reset on host restart or capacity eviction
  (10,000 per team and 100,000 per host).
- Only HTTP ingress through of-host is covered, including cache hits and
  WebSocket handshakes. Existing preview authorization still applies.
  Public TCP, upgraded frames, internal calls and Worker RATELIMIT
  bindings are outside this policy. There is no signature engine or
  request body inspection.

## Trusted identity

Use the identity key only behind a proxy that authenticates clients, strips
incoming X-Openflare-Identity and supplies one stable, unique, non-secret
identifier per principal. Configure the actual direct peer IPs in of-host.

```toml
[ingress]
identityProxies = ["192.0.2.10"]
```

The list defaults to empty. Forwarded addresses never establish trust.
With this option enabled, of-host removes the header before dispatch.
Missing, untrusted, duplicate, comma-separated, non-text, blank or oversized values (over
256 bytes) fall back to the usual client IP key. Only a digest is used in
memory. Neither the identifier nor its digest is included in telemetry.

## Security Analytics

Select **Security Analytics** for the current hour and preceding 23 or 167
UTC hour buckets. Worker, App and hostname filters apply to the totals,
hourly chart and top ten rules, hosts, countries and ASNs. Each matching
log, Skip, simulated denial or enforced denial contributes one hit. A single
request can match several rules. Rate limits contribute on exhaustion only.
An unknown country or ASN appears as a dash.

GET /api/v1/teams/{teamId}/edge-security accepts window=24h or window=7d
and optional resource and host filters. Only the analytics field uses these
filters. Without a window the query skips aggregation. The collector sends
counts separately from samples and retryable traffic windows. Each host
tracks up to 2048 distinct minute series per collection interval and keeps
incrementing existing series at capacity. New series beyond that bound and
failed deliveries can be lost. Hourly counts expire after seven days.
Historical samples are never extrapolated into totals.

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
checks HTTP responses against a test Worker for simulation, blocking, scoped Skip, rate
limiting and policy removal. This test does not require a live cluster.
