import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { request } from 'node:http'

/**
 * R2 data-plane proof against the cell's real external object-store backend.
 * The all-in-one stack wires of-provider's [s3] config at the bundled Silo
 * (MinIO-protocol) service — a network-attached, SigV4-authenticated object
 * store, not a local fake — so every assertion here crosses
 * tenant worker → native r2Bucket binding → facade → of-provider → SigV4 →
 * Silo, and bytes physically land in the backend's own volume.
 *
 * What each group proves, in terms a silently-broken path cannot fake:
 *
 *  - BYTE-EXACT: payloads covering every byte value 0x00-0xff, empty and
 *    1-byte objects, and a 256 KiB binary round trip base64-compared value
 *    for value. A lossy channel (utf8 text coercion, truncation, casing)
 *    cannot reproduce the exact byte sequence.
 *  - KEY EXACTNESS: keys with spaces, unicode, slash segments and
 *    percent-significant characters round trip through put/get/list with
 *    the exact key string — the physical-layout escaping cannot smear them.
 *  - METADATA: customMetadata/httpMetadata return byte-identical maps, and
 *    multipart complete() surfaces them on the R2Object itself.
 *  - LISTING: exact object/prefix sets per page — pagination resumes with
 *    no repeats and no skips, delimiter collapsing emits exact prefix sets,
 *    and startAfter begins at the exact successor key.
 *  - CONDITIONALS: a put guarded by the correct etag commits; the same put
 *    with a stale etag returns null AND the original bytes survive
 *    byte-exact — a backend that dropped onlyIf evaluation would overwrite.
 *    Conditional gets distinguish three tenant-visible states that a fake
 *    cannot separate: missing → null, precondition-failed → object without
 *    body, match → object with body.
 *  - NEGATIVE CONTROLS, TYPED: backend-unavailable is a thrown error whose
 *    message carries R2_PROVIDER_UNAVAILABLE — never a null (which would be
 *    indistinguishable from a missing key) and never a fake success. The
 *    same probe during the outage uses an EXISTING key, so a null here could
 *    only mean error-swallowing. Checksum mismatch and multipart terminal-
 *    state violations carry their own typed tokens.
 *  - DURABILITY: objects survive an of-provider restart (the platform holds
 *    no object state in memory) and a full silo stop/start (the backend's
 *    volume is durable) byte-exact, metadata included.
 *  - BACKEND INDEPENDENCE: object bytes are read back through minio's own
 *    client INSIDE the silo container — a channel that shares nothing with
 *    the provider — proving the bytes physically exist in the external
 *    object store rather than in any platform-side cache.
 */

const b64e = (buf) => Buffer.from(buf).toString('base64')
const b64d = (s) => new Uint8Array(Buffer.from(s, 'base64'))
const sha256hex = (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')

// The probe worker: one JSON-in/JSON-out endpoint so binary bodies cross
// losslessly inside base64 fields. Every operation reports either its
// shaped result or the exact thrown error text — the harness never has to
// guess which tenant-visible surface a failure came through.
const WORKER_SOURCE = `const b64encode = (bytes) => {
  let out = "";
  const CHUNK = 32766; // divisible by 3 — padding only ever lands at the end
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += btoa(String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CHUNK, bytes.length))));
  }
  return out;
};
const b64decode = (b64) => {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const hex = (buf) =>
  buf == null ? null : [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
// Deterministic generator shared with the harness, byte for byte: large
// payloads are synthesized inside the worker because the tenant ingress
// fairly caps request bodies at 4 MiB — the R2 write path (binding → facade
// → provider → SigV4 → backend) is identical either way. 167 is coprime to
// 256, so every byte value appears at every alignment.
const generateBytes = (size, seed) => {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 167 + seed) % 256;
  return out;
};
const specBody = (spec) =>
  spec.generate ? generateBytes(spec.generate.size, spec.generate.seed) : b64decode(spec.bodyBase64);
const normMeta = (m) =>
  m == null ? null : {
    key: m.key,
    size: m.size,
    etag: m.etag,
    httpEtag: m.httpEtag,
    uploaded: m.uploaded instanceof Date ? m.uploaded.getTime() : m.uploaded,
    version: m.version,
    storageClass: m.storageClass,
    checksums: m.checksums == null ? null : {
      md5: hex(m.checksums.md5),
      sha1: hex(m.checksums.sha1),
      sha256: hex(m.checksums.sha256),
      sha384: hex(m.checksums.sha384),
      sha512: hex(m.checksums.sha512),
    },
    httpMetadata: m.httpMetadata == null ? null : {
      contentType: m.httpMetadata.contentType ?? null,
      contentLanguage: m.httpMetadata.contentLanguage ?? null,
      contentDisposition: m.httpMetadata.contentDisposition ?? null,
      contentEncoding: m.httpMetadata.contentEncoding ?? null,
      cacheControl: m.httpMetadata.cacheControl ?? null,
      cacheExpiry: m.httpMetadata.cacheExpiry instanceof Date ? m.httpMetadata.cacheExpiry.getTime() : null,
    },
    customMetadata: m.customMetadata ?? null,
    range: m.range ?? null,
    ssecKeyMd5: m.ssecKeyMd5 ?? null,
  };
const onlyIfOf = (spec) => {
  if (!spec.onlyIf) return undefined;
  const c = {};
  if (spec.onlyIf.etagMatches !== undefined) c.etagMatches = spec.onlyIf.etagMatches;
  if (spec.onlyIf.etagDoesNotMatch !== undefined) c.etagDoesNotMatch = spec.onlyIf.etagDoesNotMatch;
  if (spec.onlyIf.uploadedBefore != null) c.uploadedBefore = new Date(spec.onlyIf.uploadedBefore);
  if (spec.onlyIf.uploadedAfter != null) c.uploadedAfter = new Date(spec.onlyIf.uploadedAfter);
  if (spec.onlyIf.secondsGranularity != null) c.secondsGranularity = spec.onlyIf.secondsGranularity;
  return c;
};

async function run(bucket, spec) {
  switch (spec.op) {
    case "put": {
      const options = {};
      if (spec.httpMetadata) options.httpMetadata = spec.httpMetadata;
      if (spec.customMetadata) options.customMetadata = spec.customMetadata;
      if (spec.storageClass) options.storageClass = spec.storageClass;
      const onlyIf = onlyIfOf(spec);
      if (onlyIf) options.onlyIf = onlyIf;
      if (spec.sha256) options.sha256 = spec.sha256;
      if (spec.md5) options.md5 = spec.md5;
      const meta = await bucket.put(spec.key, specBody(spec), options);
      return { value: normMeta(meta) };
    }
    case "get": {
      const options = {};
      const onlyIf = onlyIfOf(spec);
      if (onlyIf) options.onlyIf = onlyIf;
      if (spec.range) options.range = spec.range;
      const res = await bucket.get(spec.key, options);
      if (res === null) return { result: "null" };
      const meta = normMeta(res);
      if (!("body" in res)) return { result: "no-body", meta };
      return { result: "body", meta, bodyBase64: b64encode(new Uint8Array(await res.arrayBuffer())) };
    }
    case "head":
      return { value: normMeta(await bucket.head(spec.key)) };
    case "delete":
      await bucket.delete(spec.keys);
      return { ok: true };
    case "list": {
      const options = { prefix: spec.prefix ?? "" };
      if (spec.limit != null) options.limit = spec.limit;
      if (spec.delimiter != null) options.delimiter = spec.delimiter;
      if (spec.cursor != null) options.cursor = spec.cursor;
      if (spec.startAfter != null) options.startAfter = spec.startAfter;
      if (spec.include) options.include = spec.include;
      const r = await bucket.list(options);
      return {
        objects: r.objects.map(normMeta),
        truncated: r.truncated,
        cursor: r.truncated ? r.cursor : null,
        delimitedPrefixes: r.delimitedPrefixes,
      };
    }
    case "mp-create": {
      const options = {};
      if (spec.httpMetadata) options.httpMetadata = spec.httpMetadata;
      if (spec.customMetadata) options.customMetadata = spec.customMetadata;
      const up = await bucket.createMultipartUpload(spec.key, options);
      return { uploadId: up.uploadId, key: up.key };
    }
    case "mp-part": {
      const up = bucket.resumeMultipartUpload(spec.key, spec.uploadId);
      const part = await up.uploadPart(spec.partNumber, specBody(spec));
      return { partNumber: part.partNumber, etag: part.etag };
    }
    case "mp-complete": {
      const up = bucket.resumeMultipartUpload(spec.key, spec.uploadId);
      const meta = await up.complete(spec.parts);
      return { value: normMeta(meta) };
    }
    case "mp-abort": {
      const up = bucket.resumeMultipartUpload(spec.key, spec.uploadId);
      await up.abort();
      return { ok: true };
    }
    default:
      return { error: "unknown op " + spec.op };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/ready") return new Response("r2-probe-ready");
    if (url.pathname !== "/op") return new Response("nf", { status: 404 });
    let spec;
    try {
      spec = await request.json();
    } catch {
      return Response.json({ error: "unparseable spec" });
    }
    const bucket = spec.binding === "B2" ? env.B2 : env.BUCKET;
    if (!bucket) return Response.json({ error: "binding missing" });
    try {
      return Response.json(await run(bucket, spec));
    } catch (e) {
      return Response.json({ thrown: String((e && e.message) || e) });
    }
  },
};
`

export async function verifyR2({ api, waitFor, ingressBase, composeArgs, cell, team, name }) {
  const root = '/api/v1/cells/' + cell
  const path = root + '/teams/' + team + '/workers/' + name
  const bucket1 = name + '-a'
  const bucket2 = name + '-b'

  // Binary-safe Host-header ingress. The shared harness helper is text-only
  // and never sends request bodies; this verifier moves multi-megabyte
  // binary payloads base64-wrapped in JSON request bodies, and binary
  // correctness is the entire point of the lane.
  const ingress = (host, pathname, options = {}) =>
    new Promise((resolve, reject) => {
      const req = request(
        new URL(pathname, ingressBase),
        { method: options.method, headers: { ...options.headers, host, connection: 'close' } },
        (res) => {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('error', reject)
          res.on('end', () =>
            resolve({
              status: res.statusCode,
              body: Buffer.concat(chunks).toString(),
              rawBytes: Buffer.concat(chunks),
              headers: res.headers,
            })
          )
        }
      )
      req.on('error', reject)
      req.end(options.body)
    })

  async function data(method, url, body) {
    const response = await api(method, url, body)
    assert.ok([200, 201, 202].includes(response.status), JSON.stringify(response.body?.error))
    return response.body.data
  }
  async function applied(revision) {
    await waitFor(
      async () =>
        (await data('GET', root + '/publications/' + revision)).publication.ackStatus === 'APPLIED',
      'r2 revision ' + revision,
      180000
    )
  }
  const compose = (...args) =>
    execFileSync('docker', ['compose', ...composeArgs, ...args], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })

  // Two logical buckets in one team: the same-key isolation proof needs a
  // second bucket, and both live in the same physical backend bucket under
  // of/<tenant>/<bucket>/ — isolation is the layout's job, not ours.
  for (const bucketName of [bucket1, bucket2]) {
    const created = await api('POST', root + '/r2/buckets', { teamId: team, bucketName })
    assert.equal(created.status, 201, `r2 bucket ${bucketName}: ${JSON.stringify(created.body)}`)
  }

  await data('POST', root + '/workers', { teamId: team, name })
  const detail = await data('GET', path)
  const host = detail.hostnames.find((h) => h.kind === 'MANAGED').hostname

  const deployed = await data('POST', path + '/deploy-source', {
    compatibilityDate: '2026-09-08',
    modules: [{ name: 'main.js', type: 'esModule', text: WORKER_SOURCE }],
    bindings: [
      {
        name: 'BUCKET',
        type: 'R2',
        resourceId: bucket1,
        permissionRead: true,
        permissionWrite: true,
      },
      { name: 'B2', type: 'R2', resourceId: bucket2, permissionRead: true, permissionWrite: true },
    ],
  })
  await applied(deployed.revision)

  await waitFor(
    async () => {
      const r = await ingress(host, '/ready')
      return r.status === 200 && r.body === 'r2-probe-ready'
    },
    'r2 probe worker ingress ready',
    120000
  )

  // One round-tripped operation through the probe worker. Assertions below
  // read `out` for shaped results and `out.thrown` for typed errors.
  async function op(spec) {
    const r = await ingress(host, '/op', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(spec),
    })
    assert.equal(r.status, 200, `op ${spec.op} ingress: ${r.body?.slice(0, 200)}`)
    return JSON.parse(r.body)
  }

  // ---- helpers -------------------------------------------------------------
  const assertByteExact = async (key, expected, label, binding) => {
    const got = await op({ op: 'get', key, ...(binding ? { binding } : {}) })
    assert.equal(got.result, 'body', `${label}: expected a body, got ${got.result ?? got.thrown}`)
    assert.deepEqual(
      b64d(got.bodyBase64),
      expected,
      `${label}: byte-exact round trip (${expected.length} bytes)`
    )
    return got
  }

  // Byte-exact verification in range slices — every byte of the object is
  // compared exactly once against the expected pattern. Used for objects
  // too large to shuttle through one ingress round trip.
  const assertByteExactSliced = async (key, expected, label, sliceSize = 1024 * 1024) => {
    for (let offset = 0; offset < expected.length; offset += sliceSize) {
      const end = Math.min(offset + sliceSize, expected.length)
      const got = await op({ op: 'get', key, range: { offset, length: end - offset } })
      assert.equal(
        got.result,
        'body',
        `${label} slice@${offset}: expected a body, got ${got.result ?? got.thrown}`
      )
      assert.deepEqual(
        b64d(got.bodyBase64),
        expected.subarray(offset, end),
        `${label} slice@${offset}+${end - offset}: byte-exact`
      )
    }
  }

  // ==========================================================================
  // BYTE-EXACT ROUND TRIPS
  // ==========================================================================

  // Every byte value 0x00..0xff exactly once, in order — a single flipped,
  // dropped, or transcoded byte fails the comparison.
  const allBytes = new Uint8Array(256)
  for (let i = 0; i < 256; i++) allBytes[i] = i
  let put = await op({ op: 'put', key: 'bin/all-bytes', bodyBase64: b64e(allBytes) })
  assert.ok(put.value, 'put all-bytes must return object metadata: ' + JSON.stringify(put))
  assert.equal(put.value.size, 256)
  assert.equal(put.value.key, 'bin/all-bytes')
  assert.match(put.value.etag, /^[0-9a-f]{32}$/, 'single-part etag is the hex md5')
  assert.equal(put.value.httpEtag, `"${put.value.etag}"`, 'httpEtag is the quoted etag')
  assert.equal(put.value.storageClass, 'Standard')
  assert.ok(put.value.version.length > 0, 'version must be materialized')
  await assertByteExact('bin/all-bytes', allBytes, 'all-byte-values')

  // A larger binary covering all byte values at pseudo-random positions —
  // catches alignment/offset corruption a sequential pattern cannot.
  const big = new Uint8Array(256 * 1024)
  for (let i = 0; i < big.length; i++) big[i] = (i * 167 + 13) % 256
  put = await op({ op: 'put', key: 'bin/big', bodyBase64: b64e(big) })
  assert.equal(put.value.size, big.length)
  const bigBack = await assertByteExact('bin/big', big, '256KiB binary')
  assert.equal(bigBack.meta.size, big.length)

  // Empty and 1-byte objects — the boundary sizes channels most often
  // corrupt by treating as absent.
  for (const [key, bytes] of [
    ['bin/empty', new Uint8Array(0)],
    ['bin/one', new Uint8Array([0])],
    ['bin/ff', new Uint8Array([255])],
  ]) {
    put = await op({ op: 'put', key, bodyBase64: b64e(bytes) })
    assert.equal(put.value.size, bytes.length, `${key} size`)
    await assertByteExact(key, bytes, key)
  }

  // ---- key exactness: spaces, unicode, slashes, percent-significant chars --
  const trickyKeys = [
    'key with spaces.bin',
    'uni-äöü-.bin',
    'deep/a/b/c/d.bin',
    'percent%20and+plus&amp;?.bin',
    'trailing-slash-ok/x/',
  ]
  for (const [i, key] of trickyKeys.entries()) {
    const bytes = new Uint8Array([i, 0, 255, 128])
    const written = await op({ op: 'put', key, bodyBase64: b64e(bytes) })
    assert.equal(written.value?.key, key, `key exactness on write: ${key}`)
    const back = await assertByteExact(key, bytes, `key ${JSON.stringify(key)}`)
    assert.equal(back.meta.key, key, `key exactness on read: ${key}`)
  }

  // ---- metadata exactness ---------------------------------------------------
  const expiryMs = 1893456000000 // 2030-01-01T00:00:00Z
  put = await op({
    op: 'put',
    key: 'meta/object',
    bodyBase64: b64e(new Uint8Array([1, 2, 3])),
    httpMetadata: {
      contentType: 'application/x-of-test',
      contentLanguage: 'en',
      contentDisposition: 'attachment; filename="t.bin"',
      contentEncoding: 'identity',
      cacheControl: 'max-age=60',
      cacheExpiry: expiryMs,
    },
    customMetadata: { origin: 'verify-r2', index: '7', empty: '' },
  })
  assert.equal(put.value.customMetadata?.origin, 'verify-r2')
  const metaHead = await op({ op: 'head', key: 'meta/object' })
  assert.deepEqual(metaHead.value.customMetadata, { empty: '', index: '7', origin: 'verify-r2' })
  assert.equal(metaHead.value.httpMetadata.contentType, 'application/x-of-test')
  assert.equal(metaHead.value.httpMetadata.contentLanguage, 'en')
  assert.equal(metaHead.value.httpMetadata.contentDisposition, 'attachment; filename="t.bin"')
  assert.equal(metaHead.value.httpMetadata.contentEncoding, 'identity')
  assert.equal(metaHead.value.httpMetadata.cacheControl, 'max-age=60')
  assert.equal(metaHead.value.httpMetadata.cacheExpiry, expiryMs)

  // ---- same-key isolation across buckets ------------------------------------
  const isoA = new Uint8Array([1, 1, 1])
  const isoB = new Uint8Array([2, 2, 2])
  await op({ op: 'put', key: 'same-key', bodyBase64: b64e(isoA) })
  await op({ op: 'put', key: 'same-key', bodyBase64: b64e(isoB), binding: 'B2' })
  await assertByteExact('same-key', isoA, 'bucket A keeps its own bytes')
  await assertByteExact('same-key', isoB, 'bucket B keeps its own bytes', 'B2')

  // ==========================================================================
  // BACKEND INDEPENDENCE — bytes physically exist in the external store.
  // Read them through minio's own client inside the silo container: a
  // channel that shares no code with of-provider. The tenant layout prefix
  // is discovered, not computed — the physical layout is the provider's
  // internal business; existence + byte equality is the contract.
  // ==========================================================================
  const mc = (args) =>
    compose(
      'exec',
      '-T',
      'silo',
      'sh',
      '-ec',
      `mc alias set --quiet local http://127.0.0.1:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null 2>&1; ${args}`
    )
  const physicalListing = mc('mc ls --recursive --json local/of-r2/of/')
  // The physical bucket is shared across teams — scope every discovery to
  // this run's tenant prefix (of/<tenant>/… relative to the listed of/).
  const physicalKeys = physicalListing
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line).key)
    .filter((k) => k.startsWith(`${team}/`))
  assert.ok(
    physicalKeys.some((k) => k.endsWith('/bin/all-bytes')),
    'the all-bytes object must physically exist in the backend: ' +
      physicalKeys.slice(0, 5).join(',')
  )
  const physicalAllBytesKey = physicalKeys.find((k) => k.endsWith('/bin/all-bytes'))
  // Physical layout proof: keys are tenant-scoped (of/<tenant>/<bucket>/<key>
  // — the control plane renders logical buckets as generated physical ids, so
  // the bucket segment is opaque here by design). Tenant scoping is the
  // isolation contract the backend layout must honor.
  assert.ok(
    physicalAllBytesKey.startsWith(`${team}/`),
    `physical layout must be tenant-scoped: ${physicalAllBytesKey}`
  )
  // Bucket isolation is visible in the backend itself: the same logical key
  // written to both buckets materializes under exactly two distinct physical
  // prefixes.
  const sameKeyPrefixes = new Set(
    physicalKeys
      .filter((k) => k.endsWith('/same-key'))
      .map((k) => k.split('/').slice(0, 2).join('/'))
  )
  assert.equal(
    sameKeyPrefixes.size,
    2,
    'same-key in two buckets must occupy two distinct physical prefixes: ' +
      [...sameKeyPrefixes].join(',')
  )
  const backendSha = mc(`mc cat local/of-r2/of/${physicalAllBytesKey} | sha256sum | cut -d' ' -f1`)
    .trim()
    .split('\n')
    .at(-1)
    .trim()
  assert.equal(
    backendSha,
    sha256hex(allBytes),
    'bytes IN THE BACKEND (minio client channel) must equal what the tenant wrote'
  )

  // ==========================================================================
  // LISTING EXACTNESS — pagination, prefix, delimiter, startAfter
  // ==========================================================================
  // Deterministic tree. Ordering is bytewise: lp/a1 lp/a2 lp/b1 lp/c/d1
  // lp/c/d2 lp/c/e/f1 lp/g1. Noise key outside the prefix must never appear.
  const treeKeys = ['lp/a1', 'lp/a2', 'lp/b1', 'lp/c/d1', 'lp/c/d2', 'lp/c/e/f1', 'lp/g1']
  for (const key of treeKeys) {
    // Body is the key string itself: ASCII keys → size == key.length, so the
    // listed-size assertion below distinguishes real HEAD-fanned metadata
    // from hollow shells.
    await op({ op: 'put', key, bodyBase64: b64e(Buffer.from(key, 'utf8')) })
  }
  await op({ op: 'put', key: 'noise/z9', bodyBase64: b64e(new Uint8Array([0])) })

  const listAll = async (spec) => {
    const out = await op({ op: 'list', ...spec })
    assert.ok(!out.thrown, `list must not throw: ${out.thrown}`)
    return out
  }
  const names = (page) => page.objects.map((o) => o.key)

  // Unpaginated, no delimiter: exact full set in exact order.
  let page = await listAll({ prefix: 'lp/' })
  assert.deepEqual(names(page), treeKeys, 'full prefix listing, exact ordered set')
  assert.equal(page.truncated, false)
  assert.deepEqual(page.delimitedPrefixes, [])
  // Listed objects carry real metadata (HEAD fanout), not hollow shells.
  const a1 = page.objects.find((o) => o.key === 'lp/a1')
  assert.equal(a1.size, 5, 'listed object size is the real stored size')
  assert.match(a1.etag, /^[0-9a-f]{32}$/, 'listed object etag is materialized')
  assert.ok(a1.uploaded > 0, 'listed object uploaded timestamp is materialized')

  // Pagination at limit=2: exact pages, keyset resume, no repeats, no skips.
  const seen = []
  let cursor = null
  for (let pageIndex = 0; ; pageIndex++) {
    page = await listAll({ prefix: 'lp/', limit: 2, ...(cursor ? { cursor } : {}) })
    seen.push(...names(page))
    assert.ok(names(page).length <= 2, 'page never over-fills')
    if (!page.truncated) break
    assert.ok(
      typeof page.cursor === 'string' && page.cursor.length > 0,
      'truncated pages carry a cursor'
    )
    assert.ok(pageIndex < 10, 'pagination must terminate')
    cursor = page.cursor
  }
  assert.deepEqual(seen, treeKeys, 'paginated scan yields the exact set with no repeats or skips')

  // Delimiter collapsing: exact object set + exact prefix set.
  page = await listAll({ prefix: 'lp/', delimiter: '/' })
  assert.deepEqual(
    names(page),
    ['lp/a1', 'lp/a2', 'lp/b1', 'lp/g1'],
    'delimiter leaves top-level objects'
  )
  assert.deepEqual(page.delimitedPrefixes, ['lp/c/'], 'delimiter collapses exactly lp/c/')
  assert.equal(page.truncated, false)

  // Delimiter INSIDE the collapsed group: the next level folds exactly.
  page = await listAll({ prefix: 'lp/c/', delimiter: '/' })
  assert.deepEqual(names(page), ['lp/c/d1', 'lp/c/d2'])
  assert.deepEqual(page.delimitedPrefixes, ['lp/c/e/'])

  // Delimiter + pagination combined: mixed pages of objects and collapsed
  // prefixes, exact sequence — the hardest scan shape to get right.
  const mixedSeen = []
  const mixedPrefixes = []
  cursor = null
  for (let pageIndex = 0; ; pageIndex++) {
    page = await listAll({ prefix: 'lp/', delimiter: '/', limit: 2, ...(cursor ? { cursor } : {}) })
    mixedSeen.push(...names(page))
    mixedPrefixes.push(...page.delimitedPrefixes)
    if (!page.truncated) break
    assert.ok(pageIndex < 10, 'delimited pagination must terminate')
    cursor = page.cursor
  }
  assert.deepEqual(
    mixedSeen,
    ['lp/a1', 'lp/a2', 'lp/b1', 'lp/g1'],
    'delimited pages keep exact objects'
  )
  assert.deepEqual(mixedPrefixes, ['lp/c/'], 'delimited pages collapse the group exactly once')

  // startAfter begins at the exact successor — inclusive/exclusive off-by-one
  // cannot pass.
  page = await listAll({ prefix: 'lp/', startAfter: 'lp/a2' })
  assert.deepEqual(names(page), treeKeys.slice(2), 'startAfter is exclusive at the exact boundary')

  // An empty corner of the keyspace lists as empty, never as an error.
  page = await listAll({ prefix: 'lp/never-written/' })
  assert.deepEqual(names(page), [])
  assert.equal(page.truncated, false)

  // ==========================================================================
  // CONDITIONAL OPERATIONS
  // ==========================================================================
  const condOriginal = new Uint8Array([9, 8, 7, 6])
  put = await op({ op: 'put', key: 'cond/target', bodyBase64: b64e(condOriginal) })
  const goodEtag = put.value.etag
  const wrongEtag = goodEtag.slice(0, -1) + (goodEtag.endsWith('0') ? '1' : '0')

  // put guarded by the correct etag commits.
  put = await op({
    op: 'put',
    key: 'cond/target',
    bodyBase64: b64e(new Uint8Array([1, 1])),
    onlyIf: { etagMatches: goodEtag },
  })
  assert.ok(put.value, 'etagMatches with the current etag must commit')

  // put guarded by a stale etag returns null AND the survivor bytes are the
  // committed ones — a backend that skipped evaluation would silently
  // overwrite here.
  put = await op({
    op: 'put',
    key: 'cond/target',
    bodyBase64: b64e(new Uint8Array([3, 3, 3, 3, 3])),
    onlyIf: { etagMatches: wrongEtag },
  })
  assert.equal(put.value, null, 'etagMatches with a stale etag must reject the write')
  await assertByteExact(
    'cond/target',
    new Uint8Array([1, 1]),
    'rejected conditional put leaves bytes untouched'
  )

  // etagDoesNotMatch wildcard on an existing key rejects; on a missing key commits.
  put = await op({
    op: 'put',
    key: 'cond/target',
    bodyBase64: b64e(new Uint8Array([4])),
    onlyIf: { etagDoesNotMatch: '*' },
  })
  assert.equal(put.value, null, 'if-none-match * on an existing key must reject')
  put = await op({
    op: 'put',
    key: 'cond/fresh',
    bodyBase64: b64e(new Uint8Array([4])),
    onlyIf: { etagDoesNotMatch: '*' },
  })
  assert.ok(put.value, 'if-none-match * on a missing key must commit')

  // uploadedBefore/uploadedAfter against an EXISTING object — the object's
  // upload time is learned from head, and margins are wide (±1h) so the
  // ms/seconds-granularity distinction is irrelevant: each condition is
  // unambiguously true or false.
  put = await op({ op: 'put', key: 'cond/time', bodyBase64: b64e(new Uint8Array([5])) })
  assert.ok(put.value, 'cond/time seed commits')
  const uploadedMs = (await op({ op: 'head', key: 'cond/time' })).value.uploaded
  assert.ok(uploadedMs > 0, 'head exposes the upload timestamp')
  const HOUR = 3600000
  // uploadedBefore in the object's future → writable; in its past → rejected.
  put = await op({
    op: 'put',
    key: 'cond/time',
    bodyBase64: b64e(new Uint8Array([6])),
    onlyIf: { uploadedBefore: uploadedMs + HOUR },
  })
  assert.ok(put.value, 'uploadedBefore beyond the upload time must commit')
  put = await op({
    op: 'put',
    key: 'cond/time',
    bodyBase64: b64e(new Uint8Array([7, 7])),
    onlyIf: { uploadedBefore: uploadedMs - HOUR },
  })
  assert.equal(put.value, null, 'uploadedBefore before the upload time must reject')
  // uploadedAfter before the upload time → writable; beyond it → rejected.
  put = await op({
    op: 'put',
    key: 'cond/time',
    bodyBase64: b64e(new Uint8Array([8])),
    onlyIf: { uploadedAfter: uploadedMs - HOUR },
  })
  assert.ok(put.value, 'uploadedAfter before the upload time must commit')
  put = await op({
    op: 'put',
    key: 'cond/time',
    bodyBase64: b64e(new Uint8Array([9, 9])),
    onlyIf: { uploadedAfter: uploadedMs + HOUR },
  })
  assert.equal(put.value, null, 'uploadedAfter beyond the upload time must reject')
  // The rejected writes never landed: the survivor is the [8] write.
  await assertByteExact(
    'cond/time',
    new Uint8Array([8]),
    'rejected time-conditional puts leave bytes untouched'
  )

  // Conditional get — the three-way distinction a fake cannot separate:
  // missing → null; precondition failed → object WITHOUT body; match → object WITH body.
  const condGet = await op({ op: 'get', key: 'cond/target', onlyIf: { etagMatches: wrongEtag } })
  assert.equal(
    condGet.result,
    'no-body',
    'conditional get with wrong etag returns a bodyless object'
  )
  assert.ok(condGet.meta.key === 'cond/target', 'the bodyless object still carries identity')
  const condGetMatch = await op({
    op: 'get',
    key: 'cond/target',
    onlyIf: { etagMatches: (await op({ op: 'head', key: 'cond/target' })).value.etag },
  })
  assert.equal(condGetMatch.result, 'body', 'conditional get with the right etag returns the body')
  const condGetMissing = await op({
    op: 'get',
    key: 'cond/never',
    onlyIf: { etagMatches: wrongEtag },
  })
  assert.equal(
    condGetMissing.result,
    'null',
    'conditional get on a missing key returns null — distinguishable from precondition failure'
  )
  // etagDoesNotMatch inversion: matching etag in the exclusion set fails the condition.
  const etagNow = (await op({ op: 'head', key: 'cond/target' })).value.etag
  const condGetInv = await op({
    op: 'get',
    key: 'cond/target',
    onlyIf: { etagDoesNotMatch: etagNow },
  })
  assert.equal(
    condGetInv.result,
    'no-body',
    'etagDoesNotMatch with the current etag must fail the read condition'
  )

  // ==========================================================================
  // RANGE READS
  // ==========================================================================
  const rangeBase = new Uint8Array(1024)
  for (let i = 0; i < 1024; i++) rangeBase[i] = i % 256
  await op({ op: 'put', key: 'range/object', bodyBase64: b64e(rangeBase) })
  const ranged = await op({ op: 'get', key: 'range/object', range: { offset: 100, length: 50 } })
  assert.equal(ranged.result, 'body')
  assert.deepEqual(
    b64d(ranged.bodyBase64),
    rangeBase.subarray(100, 150),
    'offset+length reads the exact slice'
  )
  const suffixed = await op({ op: 'get', key: 'range/object', range: { suffix: 17 } })
  assert.deepEqual(
    b64d(suffixed.bodyBase64),
    rangeBase.subarray(1024 - 17),
    'suffix reads the exact tail'
  )

  // ==========================================================================
  // CHECKSUMS
  // ==========================================================================
  const chkBytes = new Uint8Array([1, 2, 3, 4, 5])
  const goodSha = sha256hex(chkBytes)
  put = await op({ op: 'put', key: 'chk/object', bodyBase64: b64e(chkBytes), sha256: goodSha })
  assert.ok(put.value, 'put with the correct sha256 commits')
  assert.equal(put.value.checksums?.sha256, goodSha, 'stored sha256 surfaces on the object')
  const badSha = goodSha.slice(0, -1) + (goodSha.endsWith('0') ? '1' : '0')
  const badPut = await op({
    op: 'put',
    key: 'chk/object2',
    bodyBase64: b64e(chkBytes),
    sha256: badSha,
  })
  assert.ok(badPut.thrown, 'a mismatched sha256 must throw, not silently store')
  assert.ok(
    badPut.thrown.includes('R2_CHECKSUM_MISMATCH'),
    `checksum failure must carry the typed token: ${badPut.thrown}`
  )
  // …and nothing was stored under the rejected key.
  const chkGhost = await op({ op: 'head', key: 'chk/object2' })
  assert.equal(chkGhost.value, null, 'rejected checksum write leaves no object')

  const delA = new Uint8Array([1, 0, 255])
  const delB = new Uint8Array([2, 0, 254])
  const delKeep = new Uint8Array([9, 9, 9])
  const delOtherBucket = new Uint8Array([8, 8, 8])
  await op({ op: 'put', key: 'del/a', bodyBase64: b64e(delA) })
  await op({ op: 'put', key: 'del/b', bodyBase64: b64e(delB) })
  await op({ op: 'put', key: 'del/keep', bodyBase64: b64e(delKeep) })
  await op({ op: 'put', key: 'del/a', bodyBase64: b64e(delOtherBucket), binding: 'B2' })
  await assertByteExact('del/a', delA, 'delete fixture del/a starts present')
  await assertByteExact('del/b', delB, 'delete fixture del/b starts present')
  const delOut = await op({ op: 'delete', keys: ['del/a', 'del/b'] })
  assert.deepEqual(delOut, { ok: true }, 'delete of existing keys succeeds')
  for (const key of ['del/a', 'del/b']) {
    const goneGet = await op({ op: 'get', key })
    assert.equal(goneGet.result, 'null', `${key} is gone after delete`)
    const goneHead = await op({ op: 'head', key })
    assert.equal(goneHead.value, null, `${key} no longer heads after delete`)
  }
  await assertByteExact('del/keep', delKeep, 'delete leaves unrelated keys byte-exact')
  await assertByteExact('del/a', delOtherBucket, 'delete is scoped to the bound bucket', 'B2')
  const afterDelete = await listAll({ prefix: 'del/' })
  assert.deepEqual(names(afterDelete), ['del/keep'], 'delete removes exactly the requested keys')
  assert.equal(afterDelete.truncated, false)

  // ==========================================================================
  // MULTIPART — the full chain against the real backend. Part bodies are
  // generated INSIDE the worker (the tenant ingress fairly caps request
  // bodies at 4 MiB; the R2 write path is identical either way) with the
  // deterministic pattern the harness reproduces byte for byte below.
  // ==========================================================================
  const patternBytes = (size, seed) => {
    const out = new Uint8Array(size)
    for (let i = 0; i < size; i++) out[i] = (i * 167 + seed) % 256
    return out
  }
  const PART = 5 * 1024 * 1024
  const part1 = patternBytes(PART, 7)
  const part2 = patternBytes(PART, 3)
  const tail = patternBytes(1023, 1)

  const mpCreate = await op({
    op: 'mp-create',
    key: 'mp/object',
    httpMetadata: { contentType: 'application/x-mp-test' },
    customMetadata: { chain: 'verify-r2' },
  })
  assert.ok(mpCreate.uploadId, 'createMultipartUpload returns an upload id')
  const mp1 = await op({
    op: 'mp-part',
    key: 'mp/object',
    uploadId: mpCreate.uploadId,
    partNumber: 1,
    generate: { size: PART, seed: 7 },
  })
  const mp2 = await op({
    op: 'mp-part',
    key: 'mp/object',
    uploadId: mpCreate.uploadId,
    partNumber: 2,
    generate: { size: PART, seed: 3 },
  })
  const mp3 = await op({
    op: 'mp-part',
    key: 'mp/object',
    uploadId: mpCreate.uploadId,
    partNumber: 3,
    generate: { size: 1023, seed: 1 },
  })
  assert.equal(mp1.partNumber, 1)
  assert.ok(mp1.etag && mp2.etag && mp3.etag, 'every part returns an etag')
  const mpDone = await op({
    op: 'mp-complete',
    key: 'mp/object',
    uploadId: mpCreate.uploadId,
    parts: [
      { partNumber: 1, etag: mp1.etag },
      { partNumber: 2, etag: mp2.etag },
      { partNumber: 3, etag: mp3.etag },
    ],
  })
  assert.ok(
    mpDone.value,
    'complete resolves to the object: ' + JSON.stringify(mpDone).slice(0, 200)
  )
  assert.equal(
    mpDone.value.size,
    PART * 2 + tail.length,
    'completed object has the exact concatenated size'
  )
  // complete() carries the metadata supplied at create — no read-back needed.
  assert.equal(
    mpDone.value.httpMetadata?.contentType,
    'application/x-mp-test',
    'complete() surfaces httpMetadata'
  )
  assert.equal(
    mpDone.value.customMetadata?.chain,
    'verify-r2',
    'complete() surfaces customMetadata'
  )
  // The completed object reads back byte-exact: the full 10.5MiB
  // concatenation, verified in 1 MiB range slices — every byte compared
  // exactly once, and the slicing exercises range reads at scale.
  const expectMp = new Uint8Array(PART * 2 + tail.length)
  expectMp.set(part1, 0)
  expectMp.set(part2, PART)
  expectMp.set(tail, PART * 2)
  await assertByteExactSliced('mp/object', expectMp, 'multipart 10MiB+ object byte-exact')
  const mpHead = await op({ op: 'head', key: 'mp/object' })
  assert.equal(mpHead.value.size, expectMp.length)
  assert.match(mpHead.value.etag, /-3$/, 'multipart objects carry the composite part-count etag')

  // Multipart negative: complete with a tampered etag must be a typed rejection.
  const mpBadCreate = await op({ op: 'mp-create', key: 'mp/bad-etag' })
  const mpb1 = await op({
    op: 'mp-part',
    key: 'mp/bad-etag',
    uploadId: mpBadCreate.uploadId,
    partNumber: 1,
    bodyBase64: b64e(new Uint8Array([1, 2, 3])),
  })
  const tampered = mpb1.etag.slice(0, -1) + (mpb1.etag.endsWith('0') ? '1' : '0')
  const mpBadComplete = await op({
    op: 'mp-complete',
    key: 'mp/bad-etag',
    uploadId: mpBadCreate.uploadId,
    parts: [{ partNumber: 1, etag: tampered }],
  })
  assert.ok(mpBadComplete.thrown, 'completing with a tampered etag must throw')
  assert.ok(
    mpBadComplete.thrown.includes('R2_MULTIPART_INVALID'),
    `tampered-etag complete carries the typed token: ${mpBadComplete.thrown}`
  )
  await op({ op: 'mp-abort', key: 'mp/bad-etag', uploadId: mpBadCreate.uploadId })

  // Multipart negative: abort then complete — terminal state is terminal.
  const mpAbortCreate = await op({ op: 'mp-create', key: 'mp/aborted' })
  await op({
    op: 'mp-part',
    key: 'mp/aborted',
    uploadId: mpAbortCreate.uploadId,
    partNumber: 1,
    bodyBase64: b64e(new Uint8Array([1, 2, 3])),
  })
  const abortOut = await op({ op: 'mp-abort', key: 'mp/aborted', uploadId: mpAbortCreate.uploadId })
  assert.ok(abortOut.ok, 'abort succeeds')
  const completeAfterAbort = await op({
    op: 'mp-complete',
    key: 'mp/aborted',
    uploadId: mpAbortCreate.uploadId,
    parts: [{ partNumber: 1, etag: mp1.etag }],
  })
  assert.ok(completeAfterAbort.thrown, 'completing an aborted upload must throw')
  assert.ok(
    completeAfterAbort.thrown.includes('R2_MULTIPART_INVALID'),
    `complete-after-abort carries the typed token: ${completeAfterAbort.thrown}`
  )

  // Multipart negative: an uploadId is scoped to its key — resuming it under
  // a different key must fail closed (the signed-token scope check).
  const mpScopeCreate = await op({ op: 'mp-create', key: 'mp/scope-a' })
  const crossKey = await op({
    op: 'mp-part',
    key: 'mp/scope-b',
    uploadId: mpScopeCreate.uploadId,
    partNumber: 1,
    bodyBase64: b64e(new Uint8Array([1, 2, 3])),
  })
  assert.ok(crossKey.thrown, 'uploadPart with a cross-key uploadId must throw')
  assert.match(
    crossKey.thrown,
    /R2_MULTIPART_INVALID|R2_INVALID_OPTIONS|BINDING/,
    `cross-key uploadId is a typed rejection: ${crossKey.thrown}`
  )

  // ==========================================================================
  // NEGATIVE CONTROLS — typed and distinguishable
  // ==========================================================================
  const missGet = await op({ op: 'get', key: 'never/written' })
  assert.equal(missGet.result, 'null', 'get on a missing key is null')
  const missHead = await op({ op: 'head', key: 'never/written' })
  assert.equal(missHead.value, null, 'head on a missing key is null')
  const missDelete = await op({ op: 'delete', keys: ['never/written'] })
  assert.ok(missDelete.ok, 'delete on a missing key is idempotent success')

  // ==========================================================================
  // RESTART PROOFS
  // ==========================================================================
  // 1. of-provider restart: the platform holds no object state in memory, so
  //    reads after a full provider restart are byte-exact, metadata included.
  compose('restart', 'of-provider')
  await waitFor(
    async () => {
      const probe = await op({ op: 'get', key: 'bin/all-bytes' }).catch(() => null)
      return probe?.result === 'body' && probe
    },
    'r2 reads after of-provider restart',
    120000,
    2000
  )
  await assertByteExact('bin/all-bytes', allBytes, 'post-provider-restart byte-exact')
  await assertByteExactSliced('mp/object', expectMp, 'post-provider-restart multipart byte-exact')
  const postRestartMeta = await op({ op: 'head', key: 'meta/object' })
  assert.deepEqual(
    postRestartMeta.value.customMetadata,
    { empty: '', index: '7', origin: 'verify-r2' },
    'metadata survives the provider restart'
  )

  // 2. silo stop: the backend is genuinely unavailable. Tenant operations
  //    must fail as TYPED THROWN ERRORS — never null (indistinguishable from
  //    a missing key) and never a fake success. The probe key EXISTS, so a
  //    null here could only mean the platform swallows backend errors.
  //    Finally-restart keeps the rest of the matrix alive on failure.
  compose('stop', 'silo')
  try {
    await waitFor(
      async () => {
        const probe = await op({ op: 'get', key: 'bin/all-bytes' }).catch(() => null)
        return probe?.thrown?.includes('R2_PROVIDER_UNAVAILABLE') && probe
      },
      'typed backend-unavailable surfaces through the tenant binding',
      120000,
      1500
    )
    const downGet = await op({ op: 'get', key: 'bin/all-bytes' })
    assert.ok(downGet.thrown, 'backend-down get must throw — null would be error-swallowing')
    assert.ok(
      downGet.thrown.includes('R2_PROVIDER_UNAVAILABLE'),
      `backend-down get carries the typed token: ${downGet.thrown}`
    )
    assert.notEqual(downGet.result, 'null', 'backend-down must never masquerade as a missing key')
    const downPut = await op({
      op: 'put',
      key: 'down/write',
      bodyBase64: b64e(new Uint8Array([1])),
    })
    assert.ok(
      downPut.thrown?.includes('R2_PROVIDER'),
      `backend-down put is a typed provider failure: ${downPut.thrown}`
    )
    const downList = await op({ op: 'list', prefix: 'lp/' })
    assert.ok(
      downList.thrown?.includes('R2_PROVIDER_UNAVAILABLE'),
      `backend-down list is a typed failure: ${downList.thrown}`
    )
    const downHead = await op({ op: 'head', key: 'bin/all-bytes' })
    assert.ok(
      downHead.thrown?.includes('R2_PROVIDER_UNAVAILABLE'),
      `backend-down head is a typed failure: ${downHead.thrown}`
    )
  } finally {
    compose('start', 'silo')
  }

  // 3. silo restart durability: the backend volume is durable — after a full
  //    stop/start the same objects read back byte-exact with metadata.
  await waitFor(
    async () => {
      const probe = await op({ op: 'get', key: 'bin/all-bytes' }).catch(() => null)
      return probe?.result === 'body' && probe
    },
    'silo back up and serving r2 reads',
    180000,
    2000
  )
  await assertByteExact('bin/all-bytes', allBytes, 'post-silo-restart byte-exact')
  await assertByteExact('bin/big', big, 'post-silo-restart 256KiB byte-exact')
  await assertByteExactSliced('mp/object', expectMp, 'post-silo-restart multipart byte-exact')
  const durableMeta = await op({ op: 'head', key: 'meta/object' })
  assert.deepEqual(
    durableMeta.value.customMetadata,
    { empty: '', index: '7', origin: 'verify-r2' },
    'custom metadata is durable across the backend restart'
  )
  assert.equal(
    durableMeta.value.httpMetadata.contentType,
    'application/x-of-test',
    'http metadata is durable'
  )
  const durableList = await listAll({ prefix: 'lp/' })
  assert.deepEqual(names(durableList), treeKeys, 'listings are exact after the backend restart')

  // Bucket lifecycle is part of the same physical contract. Deleting the
  // first bucket must enqueue STORAGE_PURGE, the cell executor must remove
  // every object below exactly that bucket prefix in the backend, and the
  // second bucket's same-key object must survive untouched.
  const bucketRows = await data('GET', root + '/r2/buckets')
  const physical1 = bucketRows.buckets.find((row) => row.bucket_name === bucket1)?.bucket_id
  const physical2 = bucketRows.buckets.find((row) => row.bucket_name === bucket2)?.bucket_id
  assert.ok(physical1 && physical2, 'both physical bucket ids are cataloged before deletion')
  const deletedWorker = await data('DELETE', path)
  assert.equal(deletedWorker.deleted, true)
  await applied(deletedWorker.revision)

  const purgeStartedResponse = await api('DELETE', root + '/r2/buckets/' + bucket1)
  assert.equal(purgeStartedResponse.status, 202, JSON.stringify(purgeStartedResponse.body))
  const purgeStarted = purgeStartedResponse.body.data
  assert.equal(purgeStarted.status, 'PURGE_PENDING')
  assert.equal(purgeStarted.channel, 'cell')
  assert.equal(typeof purgeStarted.opId, 'string')
  const purgeOp = await waitFor(
    async () => {
      const found = await data('GET', root + '/ops/' + purgeStarted.opId)
      if (found.op.status === 'FAILED') {
        throw new Error('r2 purge failed: ' + (found.op.error ?? 'no error'))
      }
      return found.op.status !== 'PENDING' && found.op
    },
    'r2 storage purge terminal',
    180000,
    1000
  )
  assert.equal(purgeOp.status, 'DONE')
  assert.equal(purgeOp.result?.complete, true)
  assert.ok(
    Number(purgeOp.result?.deletedKeys) >= 1,
    'r2 purge must delete physical objects: ' + JSON.stringify(purgeOp.result)
  )
  const afterPurgeKeys = mc('mc ls --recursive --json local/of-r2/of/')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line).key)
  assert.deepEqual(
    afterPurgeKeys.filter((key) => key.startsWith(`${team}/${physical1}/`)),
    [],
    'the backend retains no objects under the purged bucket prefix'
  )
  assert.ok(
    afterPurgeKeys.some(
      (key) => key.startsWith(`${team}/${physical2}/`) && key.endsWith('/same-key')
    ),
    'the unpurged sibling bucket keeps its physical objects'
  )
  const bucketsAfterPurge = await data('GET', root + '/r2/buckets')
  assert.ok(
    !bucketsAfterPurge.buckets.some((row) => row.bucket_name === bucket1),
    'the catalog row is retired after the completed purge'
  )

  console.log(
    'verify-r2: byte-exact binary (all byte values/empty/1B/256KiB/10MiB multipart), key exactness, metadata, isolation, backend-independent bytes, listing pagination/prefix/delimiter exactness, delete exactness, conditionals, typed negatives, provider+backend restart durability, storage purge physical removal OK'
  )
}
