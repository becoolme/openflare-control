import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  computeDesiredSourcePaths,
  parseRuntimeCapabilities,
  readRuntimeLimits,
  parseRuntimeNumericConstants,
  validateHyperdrivePinnedTcpEgressSource,
  validateEdgeSecurityHostOperatorsSource,
  validateEndpointHostGuardSource,
  validateHyperdriveTcpCallersSource,
  validatePostgresHttpPinnedEgressSource,
  validatePublicOnlyResolverSource,
} from '../lib/openflare-runtime-contract.mjs'

describe('runtime contract source parser', () => {
  it('reads the split compute_desired module without its tests', () => {
    assert.deepEqual(computeDesiredSourcePaths([]), ['snapshot-protocol/src/compute_desired.rs'])
    assert.deepEqual(
      computeDesiredSourcePaths([
        'snapshot-protocol/src/compute_desired/verify.rs',
        'snapshot-protocol/src/compute_desired/bindings.rs',
        'snapshot-protocol/src/compute_desired/tests.rs',
        'snapshot-protocol/src/compute_desired/boundary_tests.rs',
        'snapshot-protocol/src/compute_desired/tests/queues.rs',
        'snapshot-protocol/src/compute_desired/README.md',
      ]),
      [
        'snapshot-protocol/src/compute_desired.rs',
        'snapshot-protocol/src/compute_desired/bindings.rs',
        'snapshot-protocol/src/compute_desired/verify.rs',
      ]
    )

    const upstream = mkdtempSync(join(tmpdir(), 'of-split-desired-'))
    try {
      mkdirSync(join(upstream, 'snapshot-protocol/src/compute_desired/tests'), { recursive: true })
      writeFileSync(
        join(upstream, 'snapshot-protocol/src/compute_desired.rs'),
        'pub const MAX_ROOT: usize = 4;\nmod bindings;\n'
      )
      writeFileSync(
        join(upstream, 'snapshot-protocol/src/compute_desired/bindings.rs'),
        'pub const MAX_QUEUE_DELIVERY_DELAY_SECS: u32 = 86_400;\n'
      )
      writeFileSync(
        join(upstream, 'snapshot-protocol/src/compute_desired/tests/queues.rs'),
        'const MAX_ROOT: usize = 1;\n'
      )
      assert.deepEqual(
        readRuntimeLimits(upstream, [
          { name: 'MAX_ROOT', unit: 'count' },
          { name: 'MAX_QUEUE_DELIVERY_DELAY_SECS', unit: 'seconds' },
        ]),
        [
          { name: 'MAX_QUEUE_DELIVERY_DELAY_SECS', value: 86_400, unit: 'seconds' },
          { name: 'MAX_ROOT', value: 4, unit: 'count' },
        ]
      )
    } finally {
      rmSync(upstream, { recursive: true, force: true })
    }
  })

  it('resolves numeric constants, references and private constants', () => {
    const constants = parseRuntimeNumericConstants(`
      pub const MAX_A: usize = 8 * 1024;
      const MAX_B: u32 = 256;
      pub const MAX_C: usize = MAX_B + 1;
      pub const MAX_D: u64 = 1_000_000;
      fn ignored() { let MAX_E: usize = 3; }
    `)
    assert.equal(constants.get('MAX_A'), 8192)
    assert.equal(constants.get('MAX_B'), 256)
    assert.equal(constants.get('MAX_C'), 257)
    assert.equal(constants.get('MAX_D'), 1_000_000)
    assert.equal(constants.has('MAX_E'), false)
  })

  it('reads camelCase AckCapabilities fields including non-booleans', () => {
    const fields = parseRuntimeCapabilities(`
      #[derive(Default)]
      #[serde(rename_all = "camelCase")]
      pub struct AckCapabilities {
          /// doc comment
          pub cron: bool,
          #[serde(default, skip_serializing_if = "std::ops::Not::not")]
          pub service_props: bool,
          pub standalone_containers_public_tcp: Option<PublicTcpCapability>,
      }
    `)
    assert.deepEqual(fields, [
      { name: 'cron', boolean: true },
      { name: 'serviceProps', boolean: true },
      { name: 'standaloneContainersPublicTcp', boolean: false },
    ])
  })

  it('rejects a struct that drops camelCase renaming', () => {
    assert.throws(
      () =>
        parseRuntimeCapabilities(`
          pub struct AckCapabilities {
              pub cron: bool,
          }
        `),
      /camelCase/
    )
  })

  it('requires the Hyperdrive provider to dial connect-time vetted public TCP addresses', () => {
    const pgwire = `
      async fn dial_tcp(host: &str, port: u16, enforce_public: bool) -> Result<TcpStream, WireError> {
        if enforce_public && !allow_private_pg_origin() {
          let addrs = crate::egress_guard::resolve_public_tcp(host, port).await.unwrap();
          for addr in addrs {
            match TcpStream::connect(addr).await {
              Ok(sock) => return Ok(sock),
              Err(_) => {},
            }
          }
          return Err(WireError::Connect);
        }
        TcpStream::connect((host, port)).await.map_err(|_| WireError::Connect)
      }
      async fn connect_with_policy(tcp: &PgTcpCredential, timeout: Duration, enforce_public: bool) {
        connect_inner(tcp, enforce_public).await
      }
      async fn connect_inner(tcp: &PgTcpCredential, enforce_public: bool) {
        connect_plain(tcp, enforce_public).await;
        connect_ssl(tcp, Verify::EncryptionOnly, true, enforce_public).await;
      }
      async fn connect_plain(tcp: &PgTcpCredential, enforce_public: bool) {
        dial_tcp(tcp.host.as_str(), tcp.port, enforce_public).await?;
      }
      async fn connect_ssl(tcp: &PgTcpCredential, verify: Verify, tls_required: bool, enforce_public: bool) {
        dial_tcp(tcp.host.as_str(), tcp.port, enforce_public).await?;
      }
      pub async fn connect(tcp: &PgTcpCredential, timeout: Duration) {
        connect_with_policy(tcp, timeout, true).await
      }
      async fn connect_rejects_loopback_imds_and_private_hosts_before_dial() {}
    `
    const egressGuard = `
      pub async fn resolve_public_tcp(host: &str, port: u16) {
        let addrs = tokio::net::lookup_host((bare, port)).await.unwrap();
        if let Some(code) = addrs.iter().find_map(|a| deny_code(a.ip())) {
          return Err(EgressDenied { code });
        }
        Ok(addrs)
      }
      async fn resolver_refuses_non_public_answers() {}
    `

    validateHyperdrivePinnedTcpEgressSource(pgwire, egressGuard)
    assert.throws(
      () =>
        validateHyperdrivePinnedTcpEgressSource(
          pgwire.replace(
            'TcpStream::connect(addr).await',
            'TcpStream::connect((host, port)).await'
          ),
          egressGuard
        ),
      /vetted SocketAddr/
    )
    assert.throws(
      () =>
        validateHyperdrivePinnedTcpEgressSource(
          pgwire.replace(
            'return Err(WireError::Connect);',
            'let _ = TcpStream::connect((host, port)).await;\n          return Err(WireError::Connect);'
          ),
          egressGuard
        ),
      /re-resolves the origin host/
    )
    assert.throws(
      () =>
        validateHyperdrivePinnedTcpEgressSource(
          pgwire.replace('          return Err(WireError::Connect);\n', ''),
          egressGuard
        ),
      /fall through/
    )
    assert.throws(
      () =>
        validateHyperdrivePinnedTcpEgressSource(
          pgwire.replace(
            'connect_with_policy(tcp, timeout, true)',
            'connect_with_policy(tcp, timeout, false)'
          ),
          egressGuard
        ),
      /public egress policy/
    )
    assert.throws(
      () =>
        validateHyperdrivePinnedTcpEgressSource(
          pgwire,
          egressGuard.replace('addrs.iter().find_map(|a| deny_code(a.ip()))', 'false')
        ),
      /non-public resolved IP/
    )
    assert.throws(
      () =>
        validateHyperdrivePinnedTcpEgressSource(
          pgwire.replace('connect_inner(tcp, enforce_public)', 'connect_inner(tcp, false)'),
          egressGuard
        ),
      /thread the public egress policy into connect_inner/
    )
    assert.throws(
      () =>
        validateHyperdrivePinnedTcpEgressSource(
          pgwire.replace('connect_plain(tcp, enforce_public)', 'connect_plain(tcp, false)'),
          egressGuard
        ),
      /through every dial mode/
    )
    assert.throws(
      () =>
        validateHyperdrivePinnedTcpEgressSource(
          pgwire.replace('tcp.port, enforce_public', 'tcp.port, false'),
          egressGuard
        ),
      /connect_plain does not pass the public egress policy/
    )
  })

  it('requires pooled and direct Hyperdrive callers to use the enforcing production connect entry', () => {
    const caller = `
      #[cfg(not(test))]
      let dialed = pgwire::connect(tcp, self.io_timeout).await;
    `
    validateHyperdriveTcpCallersSource(caller, caller)
    assert.throws(
      () =>
        validateHyperdriveTcpCallersSource(
          caller.replace('#[cfg(not(test))]', '#[cfg(test)]'),
          caller
        ),
      /pgpool\.rs.*enforcing pgwire::connect/
    )
    assert.throws(
      () =>
        validateHyperdriveTcpCallersSource(
          caller,
          'let dialed = pgwire::connect_unrestricted_for_test();'
        ),
      /pgproxy\.rs.*enforcing pgwire::connect/
    )
  })

  it('requires the sibling PostgreSQL HTTP binding to use the pinned connect-time resolver', () => {
    const pg = `
      impl PgBackend {
      pub fn new(creds: std::sync::Arc<PgCredentialStore>) -> Self {
        Self::with_egress_policy(creds, true, None)
      }
      pub fn new_with_pinned_gateway(
        creds: std::sync::Arc<PgCredentialStore>,
        pinned_gateway: Option<String>,
      ) -> Self {
        Self::with_egress_policy(creds, true, pinned_gateway)
      }
      fn with_egress_policy(
        creds: std::sync::Arc<PgCredentialStore>,
        enforce_public: bool,
        pinned_gateway: Option<String>,
      ) -> Self {
        let client = Self::build_client(enforce_public);
        let gateway_client = pinned_gateway.as_ref().map(|_| Self::build_client(false));
        Self { client, gateway_client, pinned_gateway, creds, enforce_public }
      }
      fn build_client(public_only: bool) -> reqwest::Client {
        let mut builder = reqwest::Client::builder()
          .redirect(reqwest::redirect::Policy::none())
          .no_proxy();
        if public_only {
          builder = builder.dns_resolver(std::sync::Arc::new(
            crate::egress_guard::PublicOnlyResolver::system(),
          ));
        }
        builder.build().unwrap()
      }
      pub async fn execute(&self, endpoint: &str) {
        let pinned = self.pinned_gateway.as_deref() == Some(endpoint);
        if self.enforce_public
          && !pinned
          && crate::egress_guard::check_endpoint_host(endpoint).is_err()
        {
          return;
        }
        let client = if pinned {
          self.gateway_client.as_ref().unwrap_or(&self.client)
        } else {
          &self.client
        };
        let _ = client;
      }
      }
    `
    validatePostgresHttpPinnedEgressSource(pg)
    assert.throws(
      () => validatePostgresHttpPinnedEgressSource(pg.replace('.no_proxy()', '')),
      /redirects and ambient proxies/
    )
    assert.throws(
      () =>
        validatePostgresHttpPinnedEgressSource(
          pg.replace('PublicOnlyResolver::system()', 'SystemResolver')
        ),
      /public-only connect-time resolver/
    )
    assert.throws(
      () =>
        validatePostgresHttpPinnedEgressSource(
          pg.replace('self.pinned_gateway.as_deref() == Some(endpoint)', 'true')
        ),
      /exact endpoint match/
    )
    assert.throws(
      () => validatePostgresHttpPinnedEgressSource(pg.replace('self.enforce_public', 'true')),
      /rejects non-public endpoint literals/
    )
    assert.throws(
      () =>
        validatePostgresHttpPinnedEgressSource(
          pg.replace(
            '&self.client\n        };',
            'self.gateway_client.as_ref().unwrap_or(&self.client)\n        };'
          )
        ),
      /enforcing HTTP client/
    )
    assert.throws(
      () =>
        validatePostgresHttpPinnedEgressSource(
          pg.replace('creds, true, None', 'creds, false, None')
        ),
      /pg\.rs new no longer enables public egress enforcement/
    )
    assert.throws(
      () =>
        validatePostgresHttpPinnedEgressSource(
          pg.replace('creds, true, pinned_gateway', 'creds, false, pinned_gateway')
        ),
      /new_with_pinned_gateway no longer enables public egress enforcement/
    )
    assert.throws(
      () =>
        validatePostgresHttpPinnedEgressSource(
          pg.replace('Self::build_client(enforce_public)', 'Self::build_client(false)')
        ),
      /thread public egress enforcement/
    )
  })

  it('requires the HTTP public-only resolver to reject mixed answers before dialing', () => {
    const resolver = `
      impl Resolve for SystemResolver {
        fn resolve(&self, name: Name) -> Resolving {
          let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0)).await?.collect();
          Ok(Box::new(addrs.into_iter()) as Addrs)
        }
      }
      impl PublicOnlyResolver {
        pub fn system() -> Self {
          Self::with_inner(Arc::new(SystemResolver))
        }
      }
      impl Resolve for PublicOnlyResolver {
        fn resolve(&self, name: Name) -> Resolving {
          let lookup = self.inner.resolve(name);
          Box::pin(async move {
            let addrs: Vec<SocketAddr> = lookup.await?.collect();
            if addrs.is_empty() {
              return Err(Box::new(EgressDenied { code: "no_address" }) as _);
            }
            if let Some(code) = addrs.iter().find_map(|a| deny_code(a.ip())) {
              return Err(Box::new(EgressDenied { code }) as _);
            }
            Ok(Box::new(addrs.into_iter()) as Addrs)
          })
        }
      }
    `
    validatePublicOnlyResolverSource(resolver)
    assert.throws(
      () =>
        validatePublicOnlyResolverSource(
          resolver.replace('addrs.iter().find_map(|a| deny_code(a.ip()))', 'None')
        ),
      /non-public resolved IPs/
    )
    assert.throws(
      () =>
        validatePublicOnlyResolverSource(
          resolver.replace(
            'return Err(Box::new(EgressDenied { code }) as _);',
            'tracing::warn!("non-public answer");'
          )
        ),
      /before returning them for dialing/
    )
    assert.throws(
      () =>
        validatePublicOnlyResolverSource(
          resolver.replace(
            'Self::with_inner(Arc::new(SystemResolver))',
            'Self::with_inner(Arc::new(Fixed))'
          )
        ),
      /wraps SystemResolver/
    )
  })

  it('the pinned contract gate wires compatibility flags and edge host operators', () => {
    const gate = readFileSync(new URL('../check-openflare-contract.mjs', import.meta.url), 'utf8')
    assert.match(gate, /readEdgeSecurityHostOperators\(upstream\)/)
    assert.match(gate, /of-config\/compat\/gen_compat_flags\.py/)
    // The generator runs with cwd set to the runtime checkout, so a relative
    // OPENFLARE_DIR (as CI passes it) must not be joined a second time.
    assert.match(gate, /resolve\(upstream, 'of-config\/compat\/gen_compat_flags\.py'\)/)
    assert.match(gate, /pinnedCheckoutMismatch/)
    assert.match(gate, /canRunCompatGenerator/)
    assert.match(gate, /if \(!report && canRunCompatGenerator\) \{/)
    assert.match(gate, /--check/)
    assert.match(gate, /--ts-only/)
  })

  it('does not execute the compatibility generator before proving the pinned checkout', () => {
    const dir = mkdtempSync(join(tmpdir(), 'openflare-contract-pin-'))
    try {
      execFileSync('git', ['init', '-q'], { cwd: dir })
      mkdirSync(join(dir, 'of-config', 'compat'), { recursive: true })
      writeFileSync(
        join(dir, 'of-config', 'compat', 'gen_compat_flags.py'),
        "import pathlib\npathlib.Path('generator-ran').write_text('ran')\n"
      )
      writeFileSync(join(dir, 'README'), 'fixture\n')
      execFileSync('git', ['add', '.'], { cwd: dir })
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Contract Test',
          '-c',
          'user.email=contract-test@example.com',
          'commit',
          '-q',
          '-m',
          'fixture',
        ],
        { cwd: dir }
      )

      const result = spawnSync(
        process.execPath,
        [fileURLToPath(new URL('../check-openflare-contract.mjs', import.meta.url))],
        {
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          env: { ...process.env, OPENFLARE_DIR: dir },
          encoding: 'utf8',
        }
      )

      assert.equal(result.status, 1)
      assert.match(result.stderr, /does not match OPENFLARE_CONTRACT_REV/)
      assert.equal(
        existsSync(join(dir, 'generator-ran')),
        false,
        'a checkout that does not match the pin must never execute its generator'
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('requires wildcard host equality only for is/not and literal prefix/contains', () => {
    const edgeSecurity = `
      fn host_equals(host: &str, value: &str) -> bool {
        if let Some(suffix) = value.strip_prefix("*.") {
          return host
            .strip_suffix(suffix)
            .is_some_and(|prefix| prefix.ends_with('.'));
        }
        host == value
      }
      impl Visitor<'_> {
        fn matches(&self, c: &Condition, policy: &Compiled) -> bool {
          let value = c.value.as_str();
          let text = |s: &str| match c.op {
            Op::Prefix => s.starts_with(value),
            Op::Contains => s.contains(value),
            _ => s == value,
          };
          let found = match c.field {
            Field::Host => Some(if matches!(c.op, Op::Is | Op::Not) {
              host_equals(self.host, value)
            } else {
              text(self.host)
            }),
            Field::Method => Some(text(self.req.method().as_str())),
          };
          found == Some(true)
        }
      }
      fn edge_security_host_operators_are_explicit_for_wildcards_and_literals() {}
    `

    validateEdgeSecurityHostOperatorsSource(edgeSecurity)
    assert.throws(
      () =>
        validateEdgeSecurityHostOperatorsSource(
          edgeSecurity.replace('if matches!(c.op, Op::Is | Op::Not) ', 'if true ')
        ),
      /is\/not operators/
    )
    assert.throws(
      () =>
        validateEdgeSecurityHostOperatorsSource(
          edgeSecurity.replace('text(self.host)', 'host_equals(self.host, value)')
        ),
      /literal string matching/
    )
    assert.throws(
      () =>
        validateEdgeSecurityHostOperatorsSource(
          edgeSecurity.replace('s.starts_with(value)', 'host_equals(s, value)')
        ),
      /prefix matching/
    )
    assert.throws(
      () =>
        validateEdgeSecurityHostOperatorsSource(
          edgeSecurity.replace('s.contains(value)', 'host_equals(s, value)')
        ),
      /contains matching/
    )
    assert.throws(
      () =>
        validateEdgeSecurityHostOperatorsSource(
          edgeSecurity.replace(".is_some_and(|prefix| prefix.ends_with('.'))", '.is_some()')
        ),
      /subdomain boundary/
    )
    assert.throws(
      () =>
        validateEdgeSecurityHostOperatorsSource(
          edgeSecurity.replace('host == value', 'host.contains(value)')
        ),
      /exact/
    )
  })

  it('requires endpoint literals and localhost names to be classified before HTTP dialing', () => {
    const guard = `
      pub fn check_endpoint_host(endpoint: &str) -> Result<(), EgressDenied> {
        let bare = host.strip_prefix('[').unwrap_or(host);
        if let Ok(ip) = bare.parse::<IpAddr>() {
          return match deny_code(ip) {
            Some(code) => Err(EgressDenied { code }),
            None => Ok(()),
          };
        }
        let name = bare.trim_end_matches('.').to_ascii_lowercase();
        if name == "localhost" || name.ends_with(".localhost") {
          return Err(EgressDenied { code: "ip_loopback" });
        }
        Ok(())
      }
    `
    validateEndpointHostGuardSource(guard)
    assert.throws(
      () => validateEndpointHostGuardSource(guard.replace('deny_code(ip)', 'None')),
      /non-public IP literals/
    )
    assert.throws(
      () =>
        validateEndpointHostGuardSource(
          guard.replace('name == "localhost" || name.ends_with(".localhost")', 'false')
        ),
      /localhost names/
    )
  })
})
