import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

/**
 * Workflows data-plane proof: a declared WorkflowEntrypoint runs inside the
 * tenant's real workerd through the vendored engine, while instance operations
 * cross the control-plane cell-op chain (plane row -> cell-controller -> of-host
 * wfops facade -> engine durable object). Before this lane the all-in-one
 * matrix never created one workflow instance.
 *
 * The durability assertion is deliberately stronger than "status eventually
 * became complete":
 *
 *  - the first step writes a random execution id into KV before a SIGKILL is
 *    delivered to the tenant workerd process;
 *  - the retry step leaves exactly two external attempt markers (one failed
 *    attempt plus one successful retry) before the kill;
 *  - the instance is asleep when the process dies, so its in-memory timer is
 *    destroyed with the isolate;
 *  - after the supervisor restarts workerd, completion output must contain
 *    DIFFERENT module-generation nonces before/after the sleep, the original
 *    first-step execution id, and no additional retry markers. Replaying the
 *    steps would overwrite the KV evidence; skipping durable resume would
 *    leave the instance running forever.
 *
 * A second instance parks in waitForEvent across the same kill and is released
 * by WF_EVENT after restart. The lifecycle slice then exercises pause, resume,
 * terminate, durable delete and typed instance.not_found negatives through the
 * real op chain.
 */

const WORKFLOW_NAME = 'order-flow'
const CLASS_NAME = 'OrderFlow'

const workerSource = `import { WorkflowEntrypoint } from "cloudflare:workers";

let generationValue = null;
function generation() {
  if (generationValue === null) generationValue = crypto.randomUUID();
  return generationValue;
}
let retryAttempts = 0;

export class OrderFlow extends WorkflowEntrypoint {
  async run(event, step) {
    const payload = (event && event.payload) || {};
    const token = String(payload.token || "missing");
    if (payload.mode === "event") {
      const before = await step.do("event-before", async () => {
        await this.env.PROOF.put("ready:" + token, generation());
        return generation();
      });
      const ev = await step.waitForEvent("wait-approval", {
        type: "approval",
        timeout: "60 seconds",
      });
      const after = await step.do("event-after", async () => generation());
      return "event:" + token + ":" + before + ":" + after + ":" + ev.payload.token;
    }
    if (payload.mode === "pause") {
      await step.sleep("pause-window", "10 minutes");
      return "pause-complete:" + token;
    }

    const first = await step.do("first", async () => {
      const execution = crypto.randomUUID();
      await this.env.PROOF.put("latest-first:" + token, execution);
      return execution + ":" + generation();
    });
    const retry = await step.do(
      "retry",
      { retries: { limit: 3, delay: "50 milliseconds", backoff: "constant" } },
      async () => {
        retryAttempts += 1;
        await this.env.PROOF.put(
          "retry:" + token + ":" + crypto.randomUUID(),
          generation() + ":" + retryAttempts,
        );
        if (retryAttempts === 1) throw new Error("boom-once");
        return "retry-ok";
      },
    );
    await step.do("before-sleep", async () => {
      await this.env.PROOF.put("ready:" + token, generation());
      return "ready";
    });
    await step.sleep("restart-window", "10 seconds");
    const after = await step.do("after-restart", async () => generation());
    const parts = first.split(":");
    return "restart:" + token + ":" + parts[0] + ":" + parts[1] + ":" + after + ":" + retry;
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/ready") {
        return Response.json({ wf: typeof env.WF === "object", proof: typeof env.PROOF === "object" });
      }
      if (url.pathname === "/binding-create") {
        const options = { params: JSON.parse(url.searchParams.get("params") || "{}") };
        const id = url.searchParams.get("id");
        if (id) options.id = id;
        const instance = await env.WF.create(options);
        return Response.json({ id: instance.id });
      }
      if (url.pathname === "/binding-status") {
        const instance = await env.WF.get(url.searchParams.get("id"));
        return Response.json(await instance.status());
      }
      if (url.pathname === "/proof-latest") {
        const value = await env.PROOF.get("latest-first:" + url.searchParams.get("token"));
        return Response.json({ value });
      }
      if (url.pathname === "/proof-ready") {
        const value = await env.PROOF.get("ready:" + url.searchParams.get("token"));
        return Response.json({ ready: typeof value === "string" && value.length === 36, value });
      }
      if (url.pathname === "/proof-retry") {
        const listed = await env.PROOF.list({ prefix: "retry:" + url.searchParams.get("token") + ":" });
        return Response.json({ keys: listed.keys.map((entry) => entry.name) });
      }
      return new Response("not found", { status: 404 });
    } catch (error) {
      const message = String(error && error.message ? error.message : error);
      const status = message.includes("instance.not_found") ? 404 : 500;
      return Response.json({ error: message.slice(0, 300) }, { status });
    }
  },
};
`

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function verifyWorkflows({ api, waitFor, ingress, composeArgs, cell, team, name }) {
  const root = '/api/v1/cells/' + cell
  // workerd supervision is tenant-scoped. The SIGKILL durability proof must
  // therefore use its own team: killing the shared matrix team would also
  // sever every unrelated verifier worker that happens to be colocated in its
  // tenant process. The extra team is the blast-radius control, not a second
  // product path.
  const workflowTeam = team + '-wf'
  const path = root + '/teams/' + workflowTeam + '/workers/' + name
  const workflowPath = path + '/workflows/' + WORKFLOW_NAME

  async function data(method, url, body) {
    const response = await api(method, url, body)
    assert.ok(
      [200, 201, 202].includes(response.status),
      method + ' ' + url + ': ' + JSON.stringify(response.body?.error ?? response.body)
    )
    return response.body.data
  }

  async function applied(revision, label) {
    await waitFor(
      async () =>
        (await data('GET', root + '/publications/' + revision)).publication.ackStatus === 'APPLIED',
      label + ' revision ' + revision,
      180000
    )
  }

  async function terminalOp(opId, label) {
    return await waitFor(
      async () => {
        const current = await data('GET', root + '/ops/' + opId + '?waitMs=30000')
        return current.op.status === 'PENDING' ? false : current.op
      },
      label + ' terminal state',
      150000,
      1000
    )
  }

  async function workflowOp(kind, fields, label) {
    const started = await data('POST', workflowPath + '/ops', {
      kind,
      ...fields,
      expiresAt: Math.floor(Date.now() / 1000) + 180,
    })
    assert.equal(started.channel, 'cell')
    return await terminalOp(started.opId, label)
  }

  async function workflowOpDone(kind, fields, label) {
    const op = await workflowOp(kind, fields, label)
    assert.equal(op.status, 'DONE', label + ': ' + JSON.stringify(op))
    return op.result ?? {}
  }

  async function callWorker(host, pathname) {
    const response = await ingress(host, pathname)
    assert.equal(
      response.status,
      200,
      pathname + ': ' + response.status + ' ' + response.body.slice(0, 240)
    )
    return JSON.parse(response.body)
  }

  async function waitReady(host, label) {
    await waitFor(
      async () => {
        const ready = await callWorker(host, '/ready').catch(() => null)
        return ready?.wf === true && ready?.proof === true
      },
      label,
      120000,
      500
    )
  }

  async function proofReady(host, token) {
    const proof = await callWorker(host, '/proof-ready?token=' + encodeURIComponent(token))
    return proof.ready === true
  }

  async function proofLatest(host, token) {
    return await callWorker(host, '/proof-latest?token=' + encodeURIComponent(token))
  }

  async function proofRetryKeys(host, token) {
    const proof = await callWorker(host, '/proof-retry?token=' + encodeURIComponent(token))
    return proof.keys
  }

  async function waitWorkflowStatus(instanceId, wanted, label, timeoutMs = 120000) {
    const result = await waitFor(
      async () => {
        const current = await workflowOpDone('WF_GET', { instanceId }, label + ' get ' + instanceId)
        if (current.status === wanted) return current
        if (['complete', 'errored', 'terminated'].includes(current.status)) return current
        return false
      },
      label + ' reaches ' + wanted,
      timeoutMs,
      1000
    )
    assert.equal(result.status, wanted, label + ': ' + JSON.stringify(result))
    return result
  }

  function killTenantWorkerd() {
    // One shell loop inside the of-host container. The tenant id itself is
    // passed as argv ($1), never interpolated into shell text. workerd argv
    // contains /data/work/<tenant>/gen-N/config.live.capnp; matching that path
    // kills only this tenant's workerd process(es), never of-host or another
    // tenant. SIGKILL is intentional: durable workflow state must survive an
    // unclean engine/process death, not just a graceful deploy drain.
    const script = `
killed=0
for f in /proc/[0-9]*/cmdline; do
  pid=\${f#/proc/}
  pid=\${pid%/cmdline}
  cmd=$(tr '\\0' ' ' < "$f" 2>/dev/null || true)
  case "$cmd" in
    *"/data/work/$1/"*)
      if kill -9 "$pid" 2>/dev/null; then killed=$((killed + 1)); fi
      ;;
  esac
done
echo "workerd-kills=$killed"
`
    const output = execFileSync(
      'docker',
      [
        'compose',
        ...composeArgs,
        'exec',
        '-T',
        'of-host',
        '/bin/sh',
        '-c',
        script,
        'sh',
        workflowTeam,
      ],
      { encoding: 'utf8' }
    )
    const match = /workerd-kills=(\d+)/.exec(output)
    assert.ok(match, 'workerdkill probe produced no count: ' + output)
    assert.ok(
      Number(match[1]) >= 1,
      'no workerd process for tenant ' + workflowTeam + ' was found to kill: ' + output
    )
    return Number(match[1])
  }

  // Capability admission is part of the wiring under test. The runtime reports
  // workflows unconditionally for this binary generation and workflowsOps only
  // when pod loopback dispatch is wired; KV backs the external step evidence.
  const cellInfo = await data('GET', root)
  for (const capability of ['workflows', 'workflowsOps', 'kv']) {
    assert.equal(
      cellInfo.capabilities?.[capability],
      true,
      'all-in-one cell must report ' + capability + ' capability'
    )
  }

  await data('POST', '/api/v1/teams', {
    teamId: workflowTeam,
    name: 'Workflow SIGKILL blast-radius e2e',
  })
  const { namespace } = await data('POST', root + '/kv/namespaces', {
    teamId: workflowTeam,
    title: 'wf-proof-' + name,
  })
  await data('POST', root + '/workers', { teamId: workflowTeam, name })
  const detail = await data('GET', path)
  const host = detail.hostnames.find((h) => h.kind === 'MANAGED').hostname

  const deployed = await data('POST', path + '/deploy-source', {
    compatibilityDate: '2025-04-01',
    modules: [{ name: 'main.js', type: 'esModule', text: workerSource }],
    bindings: [
      {
        name: 'PROOF',
        type: 'KV',
        resourceId: namespace.namespace_id,
        permissionRead: true,
        permissionWrite: true,
      },
    ],
  })
  await applied(deployed.revision, 'workflow worker deploy')

  const declaration = await data('POST', path + '/workflows', {
    name: WORKFLOW_NAME,
    className: CLASS_NAME,
    binding: 'WF',
  })
  assert.equal(declaration.workflow.name, WORKFLOW_NAME)
  assert.equal(declaration.workflow.binding, 'WF')
  assert.match(
    declaration.workflow.unique_key ?? declaration.workflow.uniqueKey ?? '',
    /^[0-9a-f]{64}$/
  )
  await applied(declaration.revision, 'workflow declaration')
  await waitReady(host, 'workflow worker ready after declaration')

  const restartInstance = 'dur-' + name
  const restartToken = 'restart-' + name
  const eventInstance = 'evt-' + name
  const eventToken = 'event-' + name
  const eventPayloadToken = 'release-' + name

  // Plane-created durability instance. create() resolving as running is itself
  // significant: the facade polls until the instance record is committed, so
  // the SIGKILL below cannot be racing a merely queued in-memory registration.
  const created = await workflowOpDone(
    'WF_CREATE',
    {
      instanceId: restartInstance,
      params: { mode: 'restart', token: restartToken },
    },
    'workflow restart-durability create'
  )
  assert.equal(created.instanceId, restartInstance)
  assert.equal(created.status, 'running', JSON.stringify(created))

  // Tenant-binding-created event instance. This proves env.WF itself is the
  // real wrapped binding, not only the platform wfops facade.
  const eventParams = encodeURIComponent(JSON.stringify({ mode: 'event', token: eventToken }))
  const eventCreated = await callWorker(
    host,
    '/binding-create?id=' + encodeURIComponent(eventInstance) + '&params=' + eventParams
  )
  assert.equal(eventCreated.id, eventInstance)

  // Wait until both instances have crossed their pre-park durable boundary.
  // The extra settle covers the engine's write of the sleep/wait frame after
  // the externally visible KV marker; the 10-second sleep leaves a wide kill
  // window, so wall-clock precision is not part of the assertion.
  await waitFor(
    async () => await proofReady(host, restartToken),
    'restart instance reached its persisted sleep boundary',
    30000,
    250
  )
  await waitFor(
    async () => await proofReady(host, eventToken),
    'event instance reached its persisted wait boundary',
    30000,
    250
  )
  await sleep(750)

  const firstBefore = await proofLatest(host, restartToken)
  assert.match(firstBefore.value ?? '', /^[0-9a-f-]{36}$/)
  const retryBefore = await proofRetryKeys(host, restartToken)
  assert.equal(
    retryBefore.length,
    2,
    'retry step must leave exactly one failed plus one successful external attempt marker'
  )
  assert.equal(new Set(retryBefore).size, 2)

  const killed = killTenantWorkerd()
  assert.ok(killed >= 1)
  await waitReady(host, 'workflow worker serving after workerd SIGKILL')

  // The event instance was already parked when workerd died. Delivering this
  // event through the plane op chain must resume that exact persisted wait,
  // not create a replacement run.
  const delivered = await workflowOpDone(
    'WF_EVENT',
    {
      instanceId: eventInstance,
      eventType: 'approval',
      payload: { token: eventPayloadToken },
    },
    'workflow event delivery after restart'
  )
  assert.equal(delivered.status, 'delivered', JSON.stringify(delivered))

  const restartFinal = await waitWorkflowStatus(
    restartInstance,
    'complete',
    'workflow durability instance'
  )
  assert.equal(typeof restartFinal.output, 'string', JSON.stringify(restartFinal))
  const restartParts = restartFinal.output.split(':')
  assert.equal(restartParts.length, 6, restartFinal.output)
  assert.equal(restartParts[0], 'restart')
  assert.equal(restartParts[1], restartToken)
  assert.equal(restartParts[2], firstBefore.value)
  assert.match(restartParts[3], /^[0-9a-f-]{36}$/)
  assert.match(restartParts[4], /^[0-9a-f-]{36}$/)
  assert.notEqual(
    restartParts[3],
    restartParts[4],
    'pre/post-sleep module generation nonces must differ after the workerd SIGKILL'
  )
  assert.equal(restartParts[5], 'retry-ok')

  // No cached-step replay: the externally visible first execution id and the
  // exact two retry attempts must be unchanged after the process restart.
  const firstAfter = await proofLatest(host, restartToken)
  assert.equal(firstAfter.value, firstBefore.value)
  const retryAfter = await proofRetryKeys(host, restartToken)
  assert.deepEqual([...retryAfter].sort(), [...retryBefore].sort())

  const eventFinal = await waitWorkflowStatus(eventInstance, 'complete', 'workflow event instance')
  assert.equal(typeof eventFinal.output, 'string', JSON.stringify(eventFinal))
  const eventParts = eventFinal.output.split(':')
  assert.equal(eventParts.length, 5, eventFinal.output)
  assert.equal(eventParts[0], 'event')
  assert.equal(eventParts[1], eventToken)
  assert.notEqual(
    eventParts[2],
    eventParts[3],
    'event wait state must resume in the restarted generation, not in the dead isolate'
  )
  assert.equal(eventParts[4], eventPayloadToken)

  // Completion/result retrieval through the tenant binding must agree with the
  // result that crossed plane -> cell-controller -> of-host -> engine.
  const bindingStatus = await callWorker(
    host,
    '/binding-status?id=' + encodeURIComponent(restartInstance)
  )
  assert.equal(bindingStatus.status, 'complete')
  assert.equal(bindingStatus.output, restartFinal.output)

  // Typed negative controls: neither the tenant binding nor the platform op
  // chain may invent an unknown instance.
  const bindingMissing = await ingress(
    host,
    '/binding-status?id=' + encodeURIComponent('missing-' + name)
  )
  assert.equal(bindingMissing.status, 404, bindingMissing.body)
  assert.match(bindingMissing.body, /instance\.not_found/)
  const missingOp = await workflowOp(
    'WF_GET',
    { instanceId: 'missing-' + name },
    'workflow missing-instance negative'
  )
  assert.equal(missingOp.status, 'FAILED', JSON.stringify(missingOp))
  assert.match(missingOp.error ?? '', /instance\.not_found/)

  // State-machine lifecycle through real ops: pause holds a sleeping instance,
  // resume re-enters the persisted wait, terminate reaches the terminal state, and delete
  // is durable enough that the next get is typed not-found rather than a
  // resurrected or phantom instance.
  const pauseInstance = 'pause-' + name
  const pauseCreated = await workflowOpDone(
    'WF_CREATE',
    {
      instanceId: pauseInstance,
      params: { mode: 'pause', token: 'pause-' + name },
    },
    'workflow lifecycle create'
  )
  assert.equal(pauseCreated.instanceId, pauseInstance)
  // Creation and execution are asynchronous. Observe the durable sleep rather
  // than asserting a transient status from the create operation's readback.
  await waitWorkflowStatus(pauseInstance, 'waiting', 'workflow lifecycle before pause')

  await workflowOpDone(
    'WF_ACTION',
    { instanceId: pauseInstance, action: 'pause' },
    'workflow pause action'
  )
  await waitWorkflowStatus(pauseInstance, 'paused', 'workflow lifecycle')
  await workflowOpDone(
    'WF_ACTION',
    { instanceId: pauseInstance, action: 'resume' },
    'workflow resume action'
  )
  await waitWorkflowStatus(pauseInstance, 'waiting', 'workflow lifecycle after resume')
  await workflowOpDone(
    'WF_ACTION',
    { instanceId: pauseInstance, action: 'terminate' },
    'workflow terminate action'
  )
  await waitWorkflowStatus(pauseInstance, 'terminated', 'workflow lifecycle')

  const deleted = await workflowOpDone(
    'WF_DELETE',
    { instanceId: pauseInstance },
    'workflow durable delete'
  )
  assert.equal(deleted.status, 'deleted', JSON.stringify(deleted))
  const deletedGet = await workflowOp(
    'WF_GET',
    { instanceId: pauseInstance },
    'workflow deleted-instance negative'
  )
  assert.equal(deletedGet.status, 'FAILED', JSON.stringify(deletedGet))
  assert.match(deletedGet.error ?? '', /instance\.not_found/)
}
