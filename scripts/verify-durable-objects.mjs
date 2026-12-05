import assert from 'node:assert/strict'

/**
 * Durable Objects data-plane proof: class declaration → plane-minted storage
 * identity → real workerd actor execution with SQLite-backed storage. Before
 * this lane the runtime never executed a single DO class registration,
 * migration, alarm or storage write in a Docker deployment.
 *
 * What each assertion proves, in terms a silently-broken path cannot fake:
 *
 *  - `/inc` returning 1 then 2 — the namespace binding resolves and storage
 *    transactions commit (a broken storage layer returns no increment at
 *    all — `undefined + 1` never serializes back as the next integer).
 *  - `/sql` — the enableSql migration surface really renders: a table is
 *    created and rows accumulate inside the actor's own SQLite store.
 *  - `/alarm-state` flipping fired — `storage.setAlarm()` persisted the
 *    armed time and the runtime delivered it to the alarm() handler, which
 *    wrote the evidence back through storage.
 *  - THE durability proof: the worker is REDEPLOYED (new isolate, new
 *    workerd config generation) and the counter continues at 3 — not 1.
 *    In-memory state cannot survive the version roll; only storage that is
 *    external to the bundle (the server-minted uniqueKey on the host's
 *    localDisk path) can.
 */

const CLASS_NAME = 'Counter'

const workerSource = (marker) => `import { DurableObject } from "cloudflare:workers";

export class Counter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ready = ctx.blockConcurrencyWhile(async () => {
      await ctx.storage.put("initialized", true);
    });
  }

  async fetch(req) {
    await this.ready;
    const url = new URL(req.url);
    const s = this.ctx.storage;
    const j = (v) => Response.json(v);
    if (url.pathname === "/reset") {
      await s.delete(["n", "alarmFired", "alarmArmedAt"]);
      s.sql.exec("DROP TABLE IF EXISTS t");
      return j({ ok: true });
    }
    if (url.pathname === "/init") {
      return j({ initialized: (await s.get("initialized")) === true });
    }
    if (url.pathname === "/inc") {
      const n = ((await s.get("n")) ?? 0) + 1;
      await s.put("n", n);
      return j({ n });
    }
    if (url.pathname === "/sql") {
      s.sql.exec("CREATE TABLE IF NOT EXISTS t (k TEXT)");
      const token = url.searchParams.get("token");
      if (token) s.sql.exec("INSERT INTO t VALUES (?)", token);
      const rows = [...s.sql.exec("SELECT k FROM t ORDER BY rowid")].map((r) => r.k);
      return j({ rows });
    }
    if (url.pathname === "/alarm-arm") {
      const at = Date.now() + 2000;
      await s.delete("alarmFired");
      await s.put("alarmArmedAt", at);
      await s.setAlarm(at);
      return j({ armed: true, at });
    }
    if (url.pathname === "/alarm-state") {
      return j({
        fired: (await s.get("alarmFired")) ?? null,
        armedAt: (await s.get("alarmArmedAt")) ?? null,
        scheduled: await s.getAlarm(),
      });
    }
    return new Response("${marker}");
  }

  async alarm() {
    await this.ctx.storage.put("alarmFired", Date.now());
  }
}

export default {
  async fetch(req, env) {
    const stub = env.COUNTER.get(env.COUNTER.idFromName("one"));
    return stub.fetch(req);
  },
};
`

export async function verifyDurableObjects({ api, waitFor, ingress, cell, team, name }) {
  const root = '/api/v1/cells/' + cell
  const path = root + '/teams/' + team + '/workers/' + name
  const workerId = team + ':' + name
  async function data(method, url, body) {
    const response = await api(method, url, body)
    assert.ok([200, 201, 202].includes(response.status), JSON.stringify(response.body?.error))
    return response.body.data
  }
  async function applied(revision) {
    await waitFor(
      async () =>
        (await data('GET', root + '/publications/' + revision)).publication.ackStatus === 'APPLIED',
      'durable-objects revision ' + revision,
      180000
    )
  }

  await data('POST', root + '/workers', { teamId: team, name })
  const detail = await data('GET', path)
  const host = detail.hostnames.find((h) => h.kind === 'MANAGED').hostname

  async function deploy(marker) {
    const deployed = await data('POST', path + '/deploy-source', {
      compatibilityDate: '2025-04-01',
      modules: [{ name: 'main.js', type: 'esModule', text: workerSource(marker) }],
      bindings: [
        {
          name: 'COUNTER',
          type: 'DO',
          resourceId: workerId + ':' + CLASS_NAME,
          permissionRead: true,
          permissionWrite: true,
        },
      ],
      durableObjectClasses: [{ className: CLASS_NAME, enableSql: true }],
    })
    await applied(deployed.revision)
    await waitFor(
      async () => {
        const r = await ingress(host)
        return r.status === 200 && r.body === marker
      },
      'durable-objects worker serving ' + marker,
      120000
    )
  }

  async function call(pathname) {
    const r = await ingress(host, pathname)
    assert.equal(r.status, 200, `${pathname}: ${r.status} ${r.body.slice(0, 200)}`)
    return JSON.parse(r.body)
  }

  await deploy('do-v1')

  // Reset first: durable storage is explicitly meant to survive anything
  // this lane does, so a re-run must not inherit an earlier counter.
  await call('/reset')

  // Constructor ordering: blockConcurrencyWhile wrote the flag before any
  // request was admitted.
  assert.deepEqual(await call('/init'), { initialized: true })

  // Invocation-to-invocation persistence inside one isolate generation.
  assert.equal((await call('/inc')).n, 1)
  assert.equal((await call('/inc')).n, 2)

  // The SQLite migration surface: real rows in the actor's own store.
  const tokenA = 'do-' + name + '-a'
  const sqlFirst = await call('/sql?token=' + encodeURIComponent(tokenA))
  assert.deepEqual(sqlFirst.rows, [tokenA])

  // Alarm delivery: armed two seconds out; the handler writes its own
  // evidence back into storage. Generous upper bound — the assertion is the
  // ordering (fired >= armedAt), never wall-clock precision.
  const armed = await call('/alarm-arm')
  assert.equal(armed.armed, true)
  const alarm = await waitFor(
    async () => {
      const state = await call('/alarm-state').catch(() => null)
      return state?.fired ? state : false
    },
    'durable object alarm delivery',
    90000,
    1000
  )
  assert.ok(
    alarm.fired >= alarm.armedAt,
    `alarm must fire no earlier than its armed time: ${JSON.stringify(alarm)}`
  )

  // The durability proof: roll the worker to a new version. The isolate is
  // rebuilt from scratch — any storage that lives in memory or in the
  // bundle resets here; only the server-minted external store survives.
  await deploy('do-v2')
  assert.equal(
    (await call('/inc')).n,
    3,
    'Durable Object storage must survive a redeploy — a reset to 1 means the state never left memory'
  )
  const sqlAfter = await call('/sql')
  assert.deepEqual(sqlAfter.rows, [tokenA], 'Durable Object SQLite rows must survive a redeploy')
}
