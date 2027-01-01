/** Worker binding name derived from a Hyperdrive config name: upper-cased,
 *  non-identifier characters folded to `_`, and prefixed with `HD_` when the
 *  name starts with a digit — config names may (`1db`), JS identifiers may not,
 *  and the binding is read as `env.<NAME>` in the snippet and the starter. */
export function hyperdriveBindingName(configName: string): string {
  const base = configName.toUpperCase().replace(/[^A-Z0-9_]/g, '_') || 'HYPERDRIVE'
  return /^[0-9]/.test(base) ? `HD_${base}` : base
}

const JS_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/

/** Wrangler config for binding a Hyperdrive config from an OpenFlare Worker.
 *  The `of` CLI resolves `database_tenant` (config name or id) in the deploy
 *  team; a Cloudflare-style `id` is accepted but ignored, and the entry is
 *  rejected without `database_tenant`. */
export function hyperdriveWranglerToml(configName: string, binding: string): string {
  return `[[hyperdrive]]\nbinding = "${binding}"\ndatabase_tenant = "${configName}"`
}

/** Starter Worker deployed from a Hyperdrive config's detail page.
 *
 *  It has no npm dependencies — the console deploys raw modules without a
 *  bundler — so it speaks just enough pg-wire v3 over `cloudflare:sockets`
 *  to run one simple query. The proxy behind the binding answers the startup
 *  with AuthenticationOk and logs in upstream with the provider-held
 *  credentials, so the isolate never needs a password. */
export function hyperdriveStarterSource(binding: string): string {
  if (!JS_IDENTIFIER.test(binding))
    // i18n-ignore: internal invariant; generated binding names are validated before this point
    throw new Error(`binding name ${binding} is not a JS identifier`)
  return `import { connect } from 'cloudflare:sockets'

const enc = new TextEncoder()
const dec = new TextDecoder()
const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}
const i32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, n); return b }
const cstr = (s) => cat(enc.encode(s), new Uint8Array([0]))
const frame = (t, body) => cat(new Uint8Array([t.charCodeAt(0)]), i32(body.length + 4), body)

class Reader {
  constructor(socket) { this.r = socket.readable.getReader(); this.buf = new Uint8Array(0) }
  async fill() {
    const { value, done } = await this.r.read()
    if (done) throw new Error('connection closed by peer')
    this.buf = cat(this.buf, value)
  }
  async next() {
    while (this.buf.length < 5) await this.fill()
    const len = new DataView(this.buf.buffer, this.buf.byteOffset).getUint32(1)
    while (this.buf.length < 1 + len) await this.fill()
    const type = String.fromCharCode(this.buf[0])
    const body = this.buf.slice(5, 1 + len)
    this.buf = this.buf.slice(1 + len)
    return { type, body }
  }
}

function errorMessage(body) {
  const fields = {}
  let i = 0
  while (i < body.length && body[i] !== 0) {
    const k = String.fromCharCode(body[i++])
    let j = i
    while (body[j] !== 0) j++
    fields[k] = dec.decode(body.slice(i, j))
    i = j + 1
  }
  return (fields.C ? fields.C + ': ' : '') + (fields.M ?? 'postgres error')
}

/** Run one simple-protocol query; returns rows as objects of text values. */
async function query(hd, sql) {
  const socket = connect({ hostname: hd.host, port: Number(hd.port) })
  const writer = socket.writable.getWriter()
  const reader = new Reader(socket)
  try {
    const params = cat(cstr('user'), cstr(hd.user), cstr('database'), cstr(hd.database), new Uint8Array([0]))
    const startup = cat(i32(196608), params)
    await writer.write(cat(i32(startup.length + 4), startup))
    for (;;) {
      const m = await reader.next()
      if (m.type === 'E') throw new Error(errorMessage(m.body))
      if (m.type === 'Z') break
    }
    await writer.write(frame('Q', cstr(sql)))
    const columns = []
    const rows = []
    let failure = null
    for (;;) {
      const m = await reader.next()
      const view = new DataView(m.body.buffer, m.body.byteOffset)
      if (m.type === 'T') {
        let o = 2
        for (let c = view.getInt16(0); c > 0; c--) {
          let end = o
          while (m.body[end] !== 0) end++
          columns.push(dec.decode(m.body.slice(o, end)))
          o = end + 1 + 18
        }
      } else if (m.type === 'D') {
        const row = {}
        let o = 2
        for (let c = 0; c < view.getInt16(0); c++) {
          const len = view.getInt32(o)
          o += 4
          row[columns[c] ?? 'col' + c] = len < 0 ? null : dec.decode(m.body.slice(o, o + len))
          if (len > 0) o += len
        }
        rows.push(row)
      } else if (m.type === 'E') {
        failure = errorMessage(m.body)
      } else if (m.type === 'Z') {
        break
      }
    }
    if (failure) throw new Error(failure)
    await writer.write(frame('X', new Uint8Array(0)))
    return rows
  } finally {
    try { await socket.close() } catch {}
  }
}

export default {
  async fetch(request, env) {
    try {
      const rows = await query(env.${binding}, 'select now() as now, version() as version')
      return Response.json({ ok: true, rows })
    } catch (error) {
      return Response.json({ ok: false, error: String(error && error.message || error) }, { status: 502 })
    }
  },
}
`
}
