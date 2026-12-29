/**
 * Compare the screenshots of a UI lint crawl with an earlier run's, pixel by
 * pixel, in a browser canvas (no image library needed).
 *
 * Writes <outDir>/diff.txt and, for each changed shot, <outDir>/diff/<name>
 * with changed pixels in red over a faded copy of the new shot.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Browser } from 'playwright'

interface PixelDiff {
  ratio: number
  box: [number, number, number, number] | null
  size: string
  png: string | null
}

export async function diffShots(browser: Browser, baseDir: string, outDir: string) {
  const diffDir = join(outDir, 'diff')
  mkdirSync(diffDir, { recursive: true })
  const pngs = (dir: string) => readdirSync(dir).filter((f) => f.endsWith('.png'))
  const before = new Set(pngs(baseDir))
  const changed: { name: string; d: PixelDiff }[] = []
  const added: string[] = []
  const page = await browser.newPage()
  try {
    for (const name of pngs(outDir)) {
      if (!before.delete(name)) {
        added.push(name)
        continue
      }
      const d = await page.evaluate(comparePngs, {
        a: readFileSync(join(baseDir, name)).toString('base64'),
        b: readFileSync(join(outDir, name)).toString('base64'),
      })
      if (!d.png) continue
      writeFileSync(join(diffDir, name), Buffer.from(d.png, 'base64'))
      changed.push({ name, d })
    }
  } finally {
    await page.close()
  }
  changed.sort((x, y) => y.d.ratio - x.d.ratio)
  // Under 0.1% of pixels at the same size is nearly always a timestamp or a
  // generated id; list those names once at the end instead of ranking them.
  const minor = (d: PixelDiff) => d.ratio < 0.001 && !d.size.includes('->')
  const major = changed.filter(({ d }) => !minor(d))
  const small = changed.filter(({ d }) => minor(d))
  const pct = (r: number) => `${(r * 100).toFixed(2).padStart(6)}%`
  const report = [
    `Screenshot diff against ${baseDir}: ${major.length} changed, ${small.length} with tiny changes (ids, times), ${added.length} new, ${before.size} gone`,
    ...major.map(
      ({ name, d }) =>
        `  ${pct(d.ratio)}  ${name}  ${d.size}${d.box ? `  changed area x${d.box[0]} y${d.box[1]} ${d.box[2]}x${d.box[3]}` : ''}`
    ),
    ...added.map((n) => `     new  ${n}`),
    ...[...before].map((n) => `    gone  ${n}`),
    ...(small.length ? ['', 'Tiny changes:', ...small.map(({ name }) => `    tiny  ${name}`)] : []),
  ].join('\n')
  writeFileSync(join(outDir, 'diff.txt'), report + '\n')
  return report
}

/** Runs in the page: decode two PNGs, count differing pixels, draw a diff. */
async function comparePngs({ a, b }: { a: string; b: string }): Promise<PixelDiff> {
  const load = (src: string) =>
    new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image()
      img.onload = () => resolve(img)
      img.onerror = reject
      img.src = 'data:image/png;base64,' + src
    })
  const [ia, ib] = await Promise.all([load(a), load(b)])
  const w = Math.max(ia.width, ib.width)
  const h = Math.max(ia.height, ib.height)
  const pixels = (img: HTMLImageElement) => {
    const c = new OffscreenCanvas(w, h).getContext('2d')!
    c.fillStyle = '#fff'
    c.fillRect(0, 0, w, h)
    c.drawImage(img, 0, 0)
    return c.getImageData(0, 0, w, h).data
  }
  const pa = pixels(ia)
  const pb = pixels(ib)
  const canvas = new OffscreenCanvas(w, h)
  const ctx = canvas.getContext('2d')!
  const out = ctx.createImageData(w, h)
  let n = 0
  let [x0, y0, x1, y1] = [w, h, -1, -1]
  for (let i = 0; i < pa.length; i += 4) {
    const delta =
      Math.abs(pa[i]! - pb[i]!) +
      Math.abs(pa[i + 1]! - pb[i + 1]!) +
      Math.abs(pa[i + 2]! - pb[i + 2]!)
    if (delta > 48) {
      n++
      const p = i / 4
      const x = p % w
      const y = (p - x) / w
      x0 = Math.min(x0, x)
      y0 = Math.min(y0, y)
      x1 = Math.max(x1, x)
      y1 = Math.max(y1, y)
      out.data.set([230, 30, 30, 255], i)
    } else {
      const g = 170 + ((pb[i]! + pb[i + 1]! + pb[i + 2]!) / 3) * 0.33
      out.data.set([g, g, g, 255], i)
    }
  }
  const size = `${ia.width}x${ia.height}${ia.width !== ib.width || ia.height !== ib.height ? ` -> ${ib.width}x${ib.height}` : ''}`
  if (!n) return { ratio: 0, box: null, size, png: null }
  ctx.putImageData(out, 0, 0)
  const bytes = new Uint8Array(
    await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer()
  )
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000)
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return { ratio: n / (w * h), box: [x0, y0, x1 - x0 + 1, y1 - y0 + 1], size, png: btoa(bin) }
}
