import assert from 'node:assert/strict'
import { probePublicationConverged } from './lib/publication-convergence.mjs'
import { execFileSync } from 'node:child_process'

/**
 * Hyperdrive data-plane proof against a REAL PostgreSQL upstream. Before this
 * lane the pgProxy listener had never served a single query in a Docker
 * deployment: the whole chain — tenant worker connect() to the synthetic
 * host → egress internalTcpTargets → of-provider pgProxy → SCRAM login with
 * provider-held credentials → upstream Postgres — was only covered by
 * control-plane/state-level tests.
 *
 * The fixture is the dev overlay's `hyperdrive-pg` service: postgres:16 with
 * TLS enabled and a self-signed CA minted at container start. What each
 * assertion proves, in terms a silently-broken path cannot fake:
 *
 *  - HD_PLAIN (no sslmode → libpq `prefer` default): query succeeds AND
 *    `pg_stat_ssl` reports ssl=true — the server offers TLS, so prefer must
 *    upgrade. `current_user` is the provider-held credential user `hde2e`,
 *    never the isolate-visible placeholder `of-hd` (which does not even
 *    exist upstream).
 *  - HD_DISABLE (sslmode=disable): succeeds with ssl=false. Distinguishing:
 *    a silently dropped sslmode would fall back to `prefer` and report
 *    ssl=true, so ssl=false can only happen if `disable` threaded through
 *    creation → render-inputs → credential file → proxy.
 *  - HD_VERIFY (sslmode=verify-full + sslrootcert pin): succeeds with
 *    ssl=true against a certificate chain no public root signs.
 *  - HD_VERIFY_ALT (same but origin host is the network alias the
 *    certificate does NOT cover): fails PG_UPSTREAM_TLS. This is the control
 *    that proves hostname verification is real — without verification the
 *    connection would succeed, because chain+transport are identical.
 *  - HD_VERIFY_NOPIN (verify-full without sslrootcert): fails PG_UPSTREAM_TLS
 *    because the self-signed CA is not in the platform root store — proves
 *    chain verification is real rather than encryption-only.
 *  - HD_BADPW (valid origin, wrong password credential): fails
 *    PG_UPSTREAM_AUTH — proves the proxy really authenticates upstream with
 *    the provider-held credential instead of admitting anything.
 *
 * Sequencing note: the negative assertions only run AFTER the first positive
 * query succeeds. Credentials materialize through the render-inputs channel
 * in a single per-tenant generation, so one success proves every credential
 * of the deployment is live; before that a negative could pass vacuously as
 * PG_CREDENTIAL_UNAVAILABLE.
 */

// Minimal pg-wire v3 client embedded in the tenant worker — the same shape
// the runtime's own m17 hyperdrive test uses (startup, simple Query,
// extended Parse/Bind/Describe/Execute/Sync), no npm dependency. The proxy
// answers the startup with AuthenticationOk itself and relays everything
// after ReadyForQuery verbatim, so the client never implements SCRAM.
const WORKER_SOURCE = `import { connect } from "cloudflare:sockets";
const enc = new TextEncoder();
const dec = new TextDecoder();
const cat = (...a) => {
  const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of a) { out.set(x, o); o += x.length; }
  return out;
};
const i32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, n); return b; };
const i16 = (n) => { const b = new Uint8Array(2); new DataView(b.buffer).setInt16(0, n); return b; };
const cstr = (s) => cat(enc.encode(s), new Uint8Array([0]));
const frame = (t, body) => cat(new Uint8Array([t.charCodeAt(0)]), i32(body.length + 4), body);

class Rd {
  constructor(sock) { this.r = sock.readable.getReader(); this.buf = new Uint8Array(0); }
  async fill() {
    const { value, done } = await this.r.read();
    if (done) throw new Error("connection closed by peer");
    this.buf = cat(this.buf, value);
  }
  async msg() {
    while (this.buf.length < 5) await this.fill();
    const len = new DataView(this.buf.buffer, this.buf.byteOffset).getUint32(1);
    while (this.buf.length < 1 + len) await this.fill();
    const t = String.fromCharCode(this.buf[0]);
    const body = this.buf.slice(5, 1 + len);
    this.buf = this.buf.slice(1 + len);
    return { t, body };
  }
}

function errFields(body) {
  const f = {};
  let i = 0;
  while (i < body.length && body[i] !== 0) {
    const k = String.fromCharCode(body[i++]);
    let j = i;
    while (body[j] !== 0) j++;
    f[k] = dec.decode(body.slice(i, j));
    i = j + 1;
  }
  return { code: f.C, message: f.M };
}

async function run(hd, sql, params) {
  const sock = connect({ hostname: hd.host, port: hd.port });
  try {
    const w = sock.writable.getWriter();
    const rd = new Rd(sock);
    const kv = [["user", hd.user], ["database", hd.database]];
    const sbody = cat(i32(196608), ...kv.flatMap(([k, v]) => [cstr(k), cstr(v)]), new Uint8Array([0]));
    await w.write(cat(i32(sbody.length + 4), sbody));
    for (;;) {
      const m = await rd.msg();
      if (m.t === "E") return { error: errFields(m.body) };
      if (m.t === "Z") break;
    }
    if (params === null) {
      await w.write(frame("Q", cstr(sql)));
    } else {
      const bind = cat(
        cstr(""), cstr(""), i16(0), i16(params.length),
        ...params.flatMap((p) => { const b = enc.encode(p); return [i32(b.length), b]; }),
        i16(0));
      await w.write(cat(
        frame("P", cat(cstr(""), cstr(sql), i16(0))),
        frame("B", bind),
        frame("D", cat(enc.encode("P"), cstr(""))),
        frame("E", cat(cstr(""), i32(0))),
        frame("S", new Uint8Array(0))));
    }
    const rows = [];
    let error = null;
    for (;;) {
      const m = await rd.msg();
      if (m.t === "E") { error = errFields(m.body); continue; }
      if (m.t === "D") {
        const dv = new DataView(m.body.buffer, m.body.byteOffset);
        const n = dv.getInt16(0);
        let o = 2;
        const row = [];
        for (let c = 0; c < n; c++) {
          const l = dv.getInt32(o); o += 4;
          if (l < 0) { row.push(null); continue; }
          row.push(dec.decode(m.body.slice(o, o + l))); o += l;
        }
        rows.push(row);
      }
      if (m.t === "Z") break;
    }
    await w.write(frame("X", new Uint8Array(0))).catch(() => {});
    return error ? { error } : { rows };
  } finally {
    await sock.close().catch(() => {});
  }
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === "/ready") return new Response("hyperdrive-worker-ready");
    if (u.pathname !== "/q") return new Response("hd", { status: 404 });
    const hd = env[u.searchParams.get("b")];
    if (!hd || !hd.host) return Response.json({ error: { message: "binding missing" } });
    const sql = u.searchParams.get("sql") || "";
    const p = u.searchParams.get("p");
    const params = p === null ? null : p.split(",");
    const timer = new Promise((r) => setTimeout(() => r({ error: { message: "timeout" } }), 15000));
    try {
      const out = await Promise.race([run(hd, sql, params), timer]);
      return Response.json(out);
    } catch (e) {
      return Response.json({ error: { message: String((e && e.message) || e) } });
    }
  },
};
`

const FIXTURE_USER = 'hde2e'
const FIXTURE_PASSWORD =
  process.env.HYPERDRIVE_E2E_PG_PASSWORD ?? 'hyperdrive-e2e-fixture-credential'
const FIXTURE_DB = 'hdtest'

export async function verifyHyperdrive({ api, waitFor, ingress, composeArgs, cell, team, name }) {
  const root = '/api/v1/cells/' + cell
  const path = root + '/teams/' + team + '/workers/' + name
  async function data(method, url, body) {
    const response = await api(method, url, body)
    assert.ok([200, 201, 202].includes(response.status), JSON.stringify(response.body?.error))
    return response.body.data
  }
  async function applied(revision) {
    await waitFor(
      () => probePublicationConverged({ data, root, revision }),
      'hyperdrive revision ' + revision + ' converged',
      180000
    )
  }

  // The fixture CA is minted inside the hyperdrive-pg container at start.
  // Reading it through docker exec is the same channel the harness already
  // uses for render-inputs diagnostics; a missing fixture fails here with a
  // clear cause rather than as an opaque query error minutes later.
  let caPem
  try {
    caPem = process.env.HYPERDRIVE_PG_CONTAINER
      ? execFileSync(
          'docker',
          ['exec', process.env.HYPERDRIVE_PG_CONTAINER, 'cat', '/tmp/hyperdrive-pg-tls/ca.crt'],
          { encoding: 'utf8', maxBuffer: 64 * 1024 }
        )
      : execFileSync(
          'docker',
          [
            'compose',
            ...composeArgs,
            'exec',
            '-T',
            'hyperdrive-pg',
            'cat',
            '/tmp/hyperdrive-pg-tls/ca.crt',
          ],
          { encoding: 'utf8', maxBuffer: 64 * 1024 }
        )
  } catch (error) {
    throw new Error(
      'hyperdrive-pg fixture unreadable — the full matrix requires the dev overlay ' +
        '(COMPOSE_FILE=docker-compose.all-in-one.yml:docker-compose.all-in-one.dev.yml): ' +
        error.message,
      { cause: error }
    )
  }
  assert.ok(
    caPem.includes('-----BEGIN CERTIFICATE-----'),
    'hyperdrive-pg fixture CA is not PEM: ' + caPem.slice(0, 120)
  )
  const pin = encodeURIComponent(caPem)
  const tlsOrigin = (host) =>
    `postgres://${host}:5432/${FIXTURE_DB}?sslmode=verify-full&sslrootcert=${pin}`

  // Six origins/credential shapes, one per row of the sslmode matrix. Every
  // resource is created before the deploy so all credentials land in the
  // same render-inputs generation.
  const make = (suffix, origin, password = FIXTURE_PASSWORD) =>
    data('POST', root + '/hyperdrive', {
      teamId: team,
      name: suffix + '-' + name,
      origin,
      caching: false,
      credentials: { user: FIXTURE_USER, password },
    }).then((d) => d.hyperdrive.hyperdrive_id)

  const ids = {
    HD_PLAIN: await make('plain', `postgres://hyperdrive-pg:5432/${FIXTURE_DB}`),
    HD_DISABLE: await make(
      'disable',
      `postgres://hyperdrive-pg:5432/${FIXTURE_DB}?sslmode=disable`
    ),
    HD_VERIFY: await make('verify', tlsOrigin('hyperdrive-pg')),
    HD_VERIFY_ALT: await make('verifyalt', tlsOrigin('hyperdrive-pg-alt')),
    HD_VERIFY_NOPIN: await make(
      'verifynopin',
      `postgres://hyperdrive-pg:5432/${FIXTURE_DB}?sslmode=verify-full`
    ),
    HD_BADPW: await make(
      'badpw',
      `postgres://hyperdrive-pg:5432/${FIXTURE_DB}`,
      'definitely-wrong-password'
    ),
  }

  await data('POST', root + '/workers', { teamId: team, name })
  const detail = await data('GET', path)
  const host = detail.hostnames.find((h) => h.kind === 'MANAGED').hostname

  const deployed = await data('POST', path + '/deploy-source', {
    // 2026-09-08 is the compat date the runtime's own hyperdrive workerd
    // tests pin — cloudflare:sockets needs no flag there.
    compatibilityDate: '2026-09-08',
    modules: [{ name: 'main.js', type: 'esModule', text: WORKER_SOURCE }],
    bindings: Object.entries(ids).map(([binding, hyperdriveId]) => ({
      name: binding,
      type: 'HYPERDRIVE',
      resourceId: 'ofdb:' + hyperdriveId,
      permissionRead: true,
      permissionWrite: true,
    })),
  })
  await applied(deployed.revision)

  await waitFor(
    async () => {
      const r = await ingress(host, '/ready')
      return r.status === 200 && r.body === 'hyperdrive-worker-ready'
    },
    'hyperdrive worker ingress ready',
    120000
  )

  async function query(binding, sql, params) {
    const qs = new URLSearchParams({ b: binding, sql })
    if (params) qs.set('p', params.join(','))
    const r = await ingress(host, '/q?' + qs.toString())
    if (r.status !== 200)
      throw new Error(`query ${binding} HTTP ${r.status}: ${r.body.slice(0, 200)}`)
    return JSON.parse(r.body)
  }

  const TRANSPORT_SQL =
    'select current_user, (select ssl::text from pg_stat_ssl where pid = pg_backend_pid())'

  // Convergence gate: the first successful positive query proves the desired
  // routes AND the whole per-tenant credential generation are live in the
  // proxy. Everything after this is deterministic, never a cold-start race.
  const converged = await waitFor(
    async () => {
      const out = await query('HD_PLAIN', TRANSPORT_SQL).catch(() => null)
      if (!out || !out.rows || out.rows.length !== 1) return false
      return out.rows[0][0] === FIXTURE_USER && out.rows
    },
    'hyperdrive positive convergence (routing + credentials live)',
    150000,
    2000
  )

  // HD_PLAIN — absent sslmode defaults to libpq `prefer`: the fixture server
  // offers TLS, so the session must be encrypted. The upstream identity is
  // the provider-held credential; the isolate placeholder `of-hd` has no
  // upstream login at all, so `current_user` cannot be faked by a proxy
  // that skips real authentication.
  assert.equal(converged[0][0], FIXTURE_USER)
  assert.equal(
    converged[0][1],
    'true',
    'prefer against a TLS-offering server must upgrade to ssl=true'
  )

  // HD_DISABLE — ssl=false is unreachable unless the disable posture really
  // threaded end-to-end: a dropped sslmode would silently prefer-upgrade.
  const disabled = await query('HD_DISABLE', TRANSPORT_SQL)
  assert.ok(disabled.rows?.length === 1, JSON.stringify(disabled))
  assert.equal(disabled.rows[0][0], FIXTURE_USER)
  assert.equal(disabled.rows[0][1], 'false', 'sslmode=disable must stay plaintext')

  // HD_VERIFY — verify-full with the fixture CA pinned. No public root signs
  // this chain: a success here is only possible because the pinned PEM
  // replaced the platform roots and the SAN matches the origin host.
  const verified = await query('HD_VERIFY', TRANSPORT_SQL)
  assert.ok(verified.rows?.length === 1, JSON.stringify(verified))
  assert.equal(verified.rows[0][0], FIXTURE_USER)
  assert.equal(verified.rows[0][1], 'true', 'verify-full must be a TLS session')

  // A real write/read roundtrip through the extended query protocol — the
  // rows a mock cannot have: the token enters through Parse/Bind parameters
  // and comes back from the upstream's own storage.
  const token = 'hdprobe-' + name
  await query('HD_PLAIN', 'create table if not exists aio_probe (token text)').then((out) =>
    assert.ok(!out.error, JSON.stringify(out.error))
  )
  const inserted = await query('HD_VERIFY', 'insert into aio_probe values ($1)', [token])
  assert.ok(!inserted.error, JSON.stringify(inserted.error))
  const selected = await query('HD_VERIFY', 'select token from aio_probe where token = $1', [token])
  assert.deepEqual(selected.rows, [[token]], 'extended-protocol write/read roundtrip')

  // Negative controls — each must fail with its typed proxy error. A typed
  // TLS failure can only exist when the sslmode really reached the proxy;
  // any silent downgrade along the chain turns these into successes.
  const wrongHost = await query('HD_VERIFY_ALT', TRANSPORT_SQL)
  assert.ok(
    wrongHost.error?.message?.includes('PG_UPSTREAM_TLS'),
    'verify-full to a name the certificate does not cover must fail PG_UPSTREAM_TLS, got: ' +
      JSON.stringify(wrongHost)
  )

  const noPin = await query('HD_VERIFY_NOPIN', TRANSPORT_SQL)
  assert.ok(
    noPin.error?.message?.includes('PG_UPSTREAM_TLS'),
    'verify-full without the pin must fail PG_UPSTREAM_TLS (self-signed CA is not a public root), got: ' +
      JSON.stringify(noPin)
  )

  const badPassword = await query('HD_BADPW', TRANSPORT_SQL)
  assert.ok(
    badPassword.error?.message?.includes('PG_UPSTREAM_AUTH'),
    'a wrong upstream password must fail PG_UPSTREAM_AUTH, got: ' + JSON.stringify(badPassword)
  )
}
