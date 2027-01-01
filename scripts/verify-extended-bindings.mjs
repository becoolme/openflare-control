import assert from 'node:assert/strict'
import { bindingRecipe } from './lib/binding-recipes.mjs'
import { createHash, randomBytes } from 'node:crypto'
import { probePublicationConverged } from './lib/publication-convergence.mjs'

export async function verifyExtendedBinding({ api, waitFor, ingress, cell, team, name, scenario }) {
  const root = `/api/v1/cells/${cell}`
  const base = `${root}/teams/${team}/workers/${name}`
  async function data(method, url, body) {
    const r = await api(method, url, body)
    assert.ok(
      [200, 201, 202].includes(r.status),
      `${method} ${url}: ${r.status} ${JSON.stringify(r.body?.error)}`
    )
    return r.body.data
  }
  async function applied(revision) {
    await waitFor(
      () => probePublicationConverged({ data, root, revision }),
      'extended binding publication',
      180_000
    )
  }
  const createdWorkers = new Set()
  async function deploy(worker, source, bindings = [], extra = {}) {
    const path = `${root}/teams/${team}/workers/${worker}`
    if (!createdWorkers.has(worker)) {
      await data('POST', `${root}/workers`, { teamId: team, name: worker })
      createdWorkers.add(worker)
    }
    const result = await data('POST', `${path}/deploy-source`, {
      compatibilityDate: '2025-04-01',
      modules: [{ name: 'main.js', type: 'esModule', text: source }],
      bindings,
      ...extra,
    })
    await applied(result.revision)
    const detail = await data('GET', path)
    return detail.hostnames.find((row) => row.kind === 'MANAGED').hostname
  }
  async function observe(host, expected, path = '/') {
    await waitFor(
      async () => {
        const r = await ingress(host, path)
        if (r.status !== 200) return false
        assert.deepEqual(JSON.parse(r.body), expected)
        return true
      },
      `${scenario.id} observation`,
      120_000
    )
  }
  const binding = (type, resourceId, extra = {}) => {
    assert.equal(type, scenario.bindingRecordTemplate.type)
    return {
      ...bindingRecipe(scenario.bindingRecordTemplate, { resourceId, indexName: name }),
      ...extra,
    }
  }
  if (scenario.binding === 'service-bindings') {
    const target = `${name}-to`
    await deploy(
      target,
      `import { WorkerEntrypoint } from 'cloudflare:workers'
export class Named extends WorkerEntrypoint { async fetch() { return Response.json({ via:'named', props:this.ctx.props }) } add(a,b) { return a+b } }
export default { fetch() { return Response.json({ via:'default' }) } }`,
      [],
      { exportedClassNames: [], durableObjectClasses: [] }
    )
    const host = await deploy(
      name,
      `export default { async fetch(req,env) {
const a=await env.DEFAULT.fetch(req), b=await env.NAMED.fetch(req)
return Response.json({ direct:await a.json(), named:await b.json(), rpc:await env.NAMED.add(2,3) }) } }`,
      [
        { ...binding('SERVICE', `${team}:${target}`), name: 'DEFAULT' },
        {
          ...binding('SERVICE', `${team}:${target}`, {
            entrypoint: 'Named',
            props: JSON.stringify(scenario.props),
          }),
          name: 'NAMED',
        },
      ]
    )
    await observe(host, scenario.expected)
  } else if (scenario.binding === 'secrets') {
    const host = await deploy(
      name,
      `export default { async fetch(req,env) { const v=env.SECRET
return Response.json(v===undefined ? { present:false } : {present:true,digest:Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(v)))).map(b=>b.toString(16).padStart(2,'0')).join('')}) } }`
    )
    await observe(host, { present: false })
    for (let i = 0; i < 2; i++) {
      const value = randomBytes(24).toString('hex')
      // Secret values live in mutable render inputs. A later publication can supersede this revision;
      // the independent hash readback below proves the exact new value reached the real worker.
      await data('PUT', `${base}/secrets/SECRET`, { value })
      await observe(host, {
        present: true,
        digest: createHash('sha256').update(value).digest('hex'),
      })
      const listed = await data('GET', `${base}/secrets`)
      assert.deepEqual(listed, { keys: ['SECRET'] })
      assert.ok(!JSON.stringify(listed).includes(value), 'secret list leaked plaintext')
    }
    await data('DELETE', `${base}/secrets/SECRET`)
    await observe(host, { present: false })
    assert.deepEqual(await data('GET', `${base}/secrets`), { keys: [] })
  } else if (scenario.binding === 'unsafe-eval') {
    const source = `export default { fetch(req,env) { if(!env.CAP)return Response.json({bound:false});return Response.json({ evaluated:env.CAP.eval('6*7'), functionResult:env.CAP.newFunction('return a+b','sum','a','b')(20,22) }) } }`
    const host = await deploy(name, source)
    await observe(host, { bound: false })
    await deploy(name, source, [binding('UNSAFE_EVAL', 'unsafe-eval')])
    await observe(host, scenario.expected)
  } else if (scenario.binding === 'worker-loader') {
    const loaded = `export default {fetch(){return new Response('dynamic-module-ok')}}`
    const source = `export default { async fetch(req,env) { if(!env.CAP)return Response.json({bound:false});const stub=env.CAP.get('fixed-module',()=>({compatibilityDate:'2025-04-01',mainModule:'main.js',modules:{'main.js':${JSON.stringify(loaded)}}})); const r=await stub.getEntrypoint().fetch(req);return Response.json({loaded:await r.text()}) } }`
    const host = await deploy(name, source)
    await observe(host, { bound: false })
    await deploy(name, source, [binding('WORKER_LOADER', 'loader')])
    await observe(host, scenario.expected)
  } else if (scenario.binding === 'vectorize') {
    const created = await data('POST', `${root}/vectorize/indexes`, {
      teamId: team,
      name,
      dimensions: 3,
      metric: 'cosine',
    })
    const id = created.index.index_id
    const host = await deploy(
      name,
      `export default { async fetch(req,env) { const p=new URL(req.url).pathname
if(p==='/insert') { await env.CAP.upsert([{id:'known',values:[1,0,0]},{id:'other',values:[0,1,0]}]);return Response.json({inserted:true}) }
if(p==='/delete') {await env.CAP.deleteByIds(['known','other']);return Response.json({deleted:true})}
if(p==='/missing') return Response.json({vectors:await env.CAP.getByIds(['absent'])})
const q=await env.CAP.query([1,0,0],{topK:1});return Response.json({id:q.matches[0]?.id,score:q.matches[0]?.score}) } }`,
      [binding('VECTORIZE', id, { dimensions: 3, metric: 'cosine' })]
    )
    const inserted = await ingress(host, '/insert')
    assert.equal(inserted.status, 200)
    assert.deepEqual(JSON.parse(inserted.body), { inserted: true })
    await observe(host, { vectors: [] }, '/missing')
    await observe(host, scenario.expected)
    const deleted = await ingress(host, '/delete')
    assert.equal(deleted.status, 200)
    assert.deepEqual(JSON.parse(deleted.body), { deleted: true })
  } else throw new Error(`unregistered extended binding ${scenario.binding}`)
}
