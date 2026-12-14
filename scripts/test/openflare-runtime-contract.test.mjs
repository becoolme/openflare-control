import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  parseRuntimeCapabilities,
  parseRuntimeNumericConstants,
  validateHyperdrivePinnedTcpEgressSource,
  validateHyperdriveTcpCallersSource,
  validatePostgresHttpPinnedEgressSource,
  validatePublicOnlyResolverSource,
} from '../lib/openflare-runtime-contract.mjs'

describe('runtime contract source parser', () => {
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
      pub fn new(creds: std::sync::Arc<PgCredentialStore>) -> Self {
        Self::with_egress_policy(creds, true, None)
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
        let pinned = false;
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
      /production constructor/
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
})
