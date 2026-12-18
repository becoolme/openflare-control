import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { inflateSync } from 'node:zlib'
import { probePublicationConverged } from './lib/publication-convergence.mjs'

/**
 * Browser Run quick-action data-plane proof. The plane-only tests can mint
 * and ack BROWSER_RUN rows without any browser at all; this lane instead
 * drives the real chain:
 *
 *   quick-action API -> plane_cell_ops row -> cell-controller bridge ->
 *   tenant ingress -> sys-browser-run-runner -> env.BROWSER -> kitesurf CDP
 *   -> runner response -> cell-op ack -> unified op result
 *
 * The assertions are deliberately not "status is DONE" alone. A DONE row
 * carrying empty or fallback bytes would still be a broken product path:
 *
 *  - content must contain a marker that exists only after the engine
 *    executes page script in the viewport chosen by the quick action (the
 *    exact joined marker never appears in the input HTML);
 *  - screenshot must decode as a real PNG with the requested viewport
 *    dimensions and exact primary-color pixels at positions determined by
 *    the document layout. A tiny transparent fallback PNG, a blank raster,
 *    or a statically fabricated success response cannot satisfy it.
 *
 * The input uses inline HTML rather than the public Internet: execution is
 * deterministic and still exercises document creation, script execution,
 * layout, rasterization, CDP websocket piping, and result whitelisting.
 */

const RUNNER_NAME = 'sys-browser-run-runner'
const VIEWPORT = { width: 384, height: 320 }

function paeth(left, up, upLeft) {
  const p = left + up - upLeft
  const pa = Math.abs(p - left)
  const pb = Math.abs(p - up)
  const pc = Math.abs(p - upLeft)
  if (pa <= pb && pa <= pc) return left
  if (pb <= pc) return up
  return upLeft
}

/** Decode the 8-bit non-interlaced RGB/RGBA PNG shape browser encoders
 * emit. Strictly validating structure and filter reconstruction matters:
 * random base64 or a truncated fallback image cannot accidentally pass. */
function decodePng(bytes) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  assert.ok(bytes.length > 8, `PNG too short (${bytes.length} bytes)`)
  assert.deepEqual(
    [...bytes.subarray(0, 8)],
    [...signature],
    'screenshot does not carry the PNG signature'
  )

  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  const idat = []
  let sawIend = false

  while (offset < bytes.length) {
    assert.ok(offset + 12 <= bytes.length, 'truncated PNG chunk header')
    const length = bytes.readUInt32BE(offset)
    const type = bytes.toString('ascii', offset + 4, offset + 8)
    const start = offset + 8
    const end = start + length
    assert.ok(end + 4 <= bytes.length, `truncated PNG chunk ${type}`)
    const data = bytes.subarray(start, end)

    if (type === 'IHDR') {
      assert.equal(length, 13, 'IHDR length must be 13')
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      sawIend = true
      offset = end + 4
      break
    }
    offset = end + 4
  }

  assert.ok(sawIend, 'PNG lacks IEND')
  assert.equal(offset, bytes.length, 'PNG has trailing bytes after IEND')
  assert.ok(width > 0 && height > 0, 'PNG dimensions must be positive')
  assert.equal(bitDepth, 8, `unsupported PNG bit depth ${bitDepth}`)
  assert.ok(
    colorType === 2 || colorType === 6,
    `unsupported PNG color type ${colorType} (expected RGB or RGBA)`
  )
  assert.equal(interlace, 0, 'interlaced screenshots are outside this proof')
  assert.ok(idat.length > 0, 'PNG has no IDAT data')

  const channels = colorType === 6 ? 4 : 3
  const stride = width * channels
  const inflated = inflateSync(Buffer.concat(idat))
  assert.equal(
    inflated.length,
    (stride + 1) * height,
    `PNG pixel stream length ${inflated.length} does not match ${width}x${height}`
  )

  const pixels = Buffer.alloc(stride * height)
  let prior = Buffer.alloc(stride)
  let input = 0
  for (let y = 0; y < height; y++) {
    const filter = inflated[input++]
    const encoded = inflated.subarray(input, input + stride)
    input += stride
    const row = Buffer.alloc(stride)
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? row[x - channels] : 0
      const up = prior[x]
      const upLeft = x >= channels ? prior[x - channels] : 0
      let predictor = 0
      if (filter === 1) predictor = left
      else if (filter === 2) predictor = up
      else if (filter === 3) predictor = Math.floor((left + up) / 2)
      else if (filter === 4) predictor = paeth(left, up, upLeft)
      else if (filter !== 0) assert.fail(`unsupported PNG filter ${filter} on row ${y}`)
      row[x] = (encoded[x] + predictor) & 0xff
    }
    row.copy(pixels, y * stride)
    prior = row
  }
  return { width, height, channels, pixels }
}

function pixel(png, x, y) {
  assert.ok(x >= 0 && x < png.width, `x ${x} outside PNG width ${png.width}`)
  assert.ok(y >= 0 && y < png.height, `y ${y} outside PNG height ${png.height}`)
  const at = (y * png.width + x) * png.channels
  return [
    png.pixels[at],
    png.pixels[at + 1],
    png.pixels[at + 2],
    png.channels === 4 ? png.pixels[at + 3] : 255,
  ]
}

function xorshiftSequence(index) {
  let state = 0x6d2b79f5
  for (let i = 0; i <= index; i++) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
  }
  return state
}

function expectedNoisePixel(x, y) {
  const at = (y * 768 + x) * 3
  return [
    xorshiftSequence(at) & 0xff,
    xorshiftSequence(at + 1) & 0xff,
    xorshiftSequence(at + 2) & 0xff,
    255,
  ]
}

function htmlDocument(body) {
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<title>browser-run-e2e</title>' +
    '<style>html,body{margin:0;width:100%;height:100%;background:#000}</style>' +
    '</head><body>' +
    body +
    '</body></html>'
  )
}

export async function verifyBrowserRun({ api, waitFor, ingress, cell, team, name }) {
  const root = '/api/v1/cells/' + cell
  const browserRun = root + '/teams/' + team + '/browser-run'
  const runnerId = team + ':' + RUNNER_NAME

  async function data(method, url, body) {
    const response = await api(method, url, body)
    assert.ok(
      [200, 201, 202].includes(response.status),
      method + ' ' + url + ': ' + JSON.stringify(response.body?.error ?? response.body)
    )
    return response.body.data
  }

  async function applied(revision) {
    await waitFor(
      () => probePublicationConverged({ data, root, revision }),
      'browser-run runner revision ' + revision + ' converged',
      180000
    )
  }

  // Capability admission is part of the wiring under test: the plane must
  // have learned browser=true plus the separate browserRun bridge bit from
  // the cell's signed-desired ACKs before it will mint quick actions.
  const overview = await waitFor(
    async () => {
      const current = await data('GET', root + '/browser-run').catch(() => null)
      return current?.capability === true && current?.support?.quickActions?.status === 'supported'
        ? current
        : false
    },
    'browser-run capability inventory',
    120000
  )
  assert.equal(overview.engine, 'kitesurf')
  assert.equal(overview.runnerName, RUNNER_NAME)

  const provisioned = await data('POST', browserRun + '/runner')
  assert.equal(provisioned.name, RUNNER_NAME)
  assert.match(provisioned.host, /^br-[0-9a-f]{16}\.browser-run\.internal$/)
  assert.deepEqual(provisioned.actions, ['content', 'screenshot', 'pdf'])
  assert.equal(typeof provisioned.revision, 'number')
  await applied(provisioned.revision)

  // The publication ACK proves signed desired state; it is not by itself a
  // serving proof. Poll the runner's fixed internal route until the worker
  // answers with its own authentication failure. Only the real runner worker
  // can produce this exact response — unknown hosts and cold-start/platform
  // errors keep polling instead of being mistaken for readiness.
  await waitFor(
    async () => {
      const probe = await ingress(provisioned.host, '/__openflare/browser-run', {
        method: 'POST',
      }).catch(() => null)
      if (probe?.status !== 401) return false
      try {
        return JSON.parse(probe.body).error === 'unauthorized'
      } catch {
        return false
      }
    },
    'browser runner serving its authenticated route',
    180000,
    1000
  )

  async function quickAction(action, input) {
    const started = await data('POST', browserRun + '/quick-actions/' + action, {
      input,
      // Cold kitesurf compilation plus a bounded browser interaction can be
      // slow, but this remains finite: the bridge itself times out at 30 s.
      expiresAt: Math.floor(Date.now() / 1000) + 210,
    })
    assert.equal(started.channel, 'cell')
    assert.equal(started.action, action)
    assert.equal(started.runner, runnerId)
    assert.equal(typeof started.opId, 'string')

    const found = await waitFor(
      async () => {
        const current = await data('GET', root + '/ops/' + started.opId + '?waitMs=30000')
        assert.equal(current.channel, 'cell')
        return current.op.status === 'PENDING' ? false : current.op
      },
      'browser-run ' + action + ' op terminal state',
      150000,
      1000
    )
    assert.equal(found.kind, 'BROWSER_RUN')
    assert.equal(found.workerId, runnerId)
    assert.equal(found.status, 'DONE', found.error ?? 'op did not finish DONE')
    assert.equal(found.result?.ok, true)
    assert.equal(found.result?.action, action)
    return { opId: started.opId, result: found.result }
  }

  // Content proof: the complete expected marker is not present contiguously
  // in the input. The page script computes it from live viewport state and
  // mutates both the element text/id and a document attribute. Receiving it
  // in outerHTML therefore proves real parsing + script execution + CDP
  // evaluation, not a reflected input string.
  const token = 'browser-run-proof-' + name
  const contentHtml = htmlDocument(
    '<div id="probe">static</div><script>' +
      'const probe=document.getElementById("probe");' +
      'probe.textContent=["' +
      token +
      '",String(window.innerWidth),String(window.innerHeight)].join(":");' +
      'probe.id="probe-rendered";' +
      'document.documentElement.setAttribute("data-browser-run-proof",probe.textContent);' +
      '</script>'
  )
  // The page joins all three fields with colons. That complete browser-emitted
  // form is absent from the input: the input contains only the token literal
  // and the join expression as separate source text.
  const browserProof = token + ':' + VIEWPORT.width + ':' + VIEWPORT.height
  assert.ok(!contentHtml.includes(browserProof), 'test input must not contain the final proof')

  const contentRun = await quickAction('content', {
    html: contentHtml,
    viewport: VIEWPORT,
    timeout: 25000,
  })
  const content = contentRun.result
  assert.equal(content.contentType, 'text/html')
  assert.equal(content.encoding, 'utf8')
  assert.equal(typeof content.body, 'string')
  const proofMatch = /data-browser-run-proof="([^"]+)"/.exec(content.body)
  assert.ok(proofMatch, 'rendered outerHTML lacks the script-installed proof attribute')
  assert.equal(proofMatch[1], browserProof)
  assert.ok(
    content.body.includes('id="probe-rendered">' + browserProof + '<'),
    'rendered outerHTML must carry the script-mutated element id and text'
  )

  // Screenshot proof: three positioned primary-color rectangles over a black
  // viewport. Sample points sit far from antialiased edges. Exact dimensions
  // plus exact decoded RGBA values are impossible for the engine's documented
  // 1x1 transparent error fallback or for a blank/mock raster to satisfy.
  const screenshotHtml = htmlDocument(
    '<div style="position:absolute;left:0;top:0;width:96px;height:96px;background:#f00"></div>' +
      '<div style="position:absolute;left:128px;top:96px;width:96px;height:96px;background:#0f0"></div>' +
      '<div style="position:absolute;left:256px;top:192px;width:128px;height:128px;background:#00f"></div>'
  )
  const screenshotRun = await quickAction('screenshot', {
    html: screenshotHtml,
    viewport: VIEWPORT,
    timeout: 25000,
    screenshotOptions: { type: 'png' },
  })
  const screenshot = screenshotRun.result
  assert.equal(screenshot.contentType, 'image/png')
  assert.equal(screenshot.encoding, 'base64')
  assert.equal(typeof screenshot.body, 'string')
  const pngBytes = Buffer.from(screenshot.body, 'base64')
  assert.ok(pngBytes.length > 100, 'screenshot PNG is implausibly small')
  const png = decodePng(pngBytes)
  assert.equal(png.width, VIEWPORT.width, 'screenshot width must be the emulated viewport width')
  assert.equal(
    png.height,
    VIEWPORT.height,
    'screenshot height must be the emulated viewport height'
  )
  assert.deepEqual(pixel(png, 24, 24), [255, 0, 0, 255], 'red rectangle pixel')
  assert.deepEqual(pixel(png, 160, 128), [0, 255, 0, 255], 'green rectangle pixel')
  assert.deepEqual(pixel(png, 320, 240), [0, 0, 255, 255], 'blue rectangle pixel')
  assert.deepEqual(pixel(png, 112, 24), [0, 0, 0, 255], 'black background pixel')

  // Large-result proof: a 768x768 canvas of deterministic high-entropy pixels
  // cannot compress below the inline journal budget, while remaining below the
  // artifact cap. The op result must therefore be a truthful reference, and
  // the authorized artifact endpoint must return exactly the digest-identified
  // PNG bytes. Pixel samples still prove real rasterization; byte identity is
  // proven by sha256 rather than by trusting the reference metadata.
  const noiseScript =
    'const c=document.createElement("canvas");c.width=c.height=768;' +
    'document.body.appendChild(c);const g=c.getContext("2d");' +
    'const im=g.createImageData(768,768);let s=0x6d2b79f5;' +
    'for(let i=0;i<im.data.length;i+=4){' +
    'for(let j=0;j<3;j++){s^=s<<13;s^=s>>>17;s^=s<<5;s>>>=0;im.data[i+j]=s&255}' +
    'im.data[i+3]=255}g.putImageData(im,0,0)'
  const largeHtml = htmlDocument('<script>' + noiseScript + '</script>')
  const largeRun = await quickAction('screenshot', {
    html: largeHtml,
    viewport: { width: 768, height: 768 },
    timeout: 25000,
    screenshotOptions: { type: 'png' },
  })
  const large = largeRun.result
  assert.equal(large.contentType, 'image/png')
  assert.equal(large.encoding, 'artifact')
  assert.equal(large.body, undefined, 'large output must not be journaled inline')
  assert.equal(large.bodyRef?.kind, 'plane-browser-run-artifact')
  assert.equal(large.bodyRef?.opId, largeRun.opId)
  assert.ok(large.bodyBytes > 1024 * 1024, 'noise PNG must exceed the inline budget')
  assert.match(large.bodySha256 ?? '', /^[0-9a-f]{64}$/)
  const artifactResponse = await api(
    'GET',
    browserRun + '/runs/' + largeRun.opId + '/artifact',
    undefined,
    true
  )
  assert.equal(artifactResponse.status, 200)
  const artifactBytes = Buffer.from(artifactResponse.rawBytes ?? artifactResponse.body)
  assert.equal(artifactBytes.length, large.bodyBytes)
  assert.equal(createHash('sha256').update(artifactBytes).digest('hex'), large.bodySha256)
  const largePng = decodePng(artifactBytes)
  assert.equal(largePng.width, 768)
  assert.equal(largePng.height, 768)
  for (const [x, y] of [
    [0, 0],
    [17, 19],
    [383, 384],
    [767, 767],
  ]) {
    assert.deepEqual(pixel(largePng, x, y), expectedNoisePixel(x, y), `noise pixel ${x},${y}`)
  }

  // The management inventory intentionally summarizes rather than exfiltrates
  // bodies. Check the same terminal rows through that surface too: this is
  // what the console renders after the quick action completes.
  const inventory = await data('GET', browserRun + '/runs')
  assert.equal(inventory.scope, 'control-plane-quick-actions')
  for (const expected of [
    { opId: contentRun.opId, action: 'content', encoding: 'utf8' },
    { opId: screenshotRun.opId, action: 'screenshot', encoding: 'base64' },
    { opId: largeRun.opId, action: 'screenshot', encoding: 'artifact' },
  ]) {
    const run = inventory.runs.find((candidate) => candidate.id === expected.opId)
    assert.ok(run, expected.action + ' run missing from inventory')
    assert.equal(run.status, 'DONE')
    assert.equal(run.action, expected.action)
    assert.equal(run.runner, runnerId)
    assert.equal(run.host, provisioned.host)
    assert.equal(run.input?.type, 'html')
    assert.equal(run.result?.encoding, expected.encoding)
    assert.ok(run.result?.bytes > 0, 'inventory must carry a non-empty result summary')
    assert.ok(!JSON.stringify(run).includes(token), 'inventory must not leak the HTML/body proof')
  }
}
