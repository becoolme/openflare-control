/**
 * Size-capped tool-result rendering. Oversized JSON is shrunk structurally so
 * the emitted text remains valid JSON and every cut carries an explicit
 * truncation marker. The allocation algorithm is adapted from Cloudflare's
 * Apache-2.0 cloudflare-mcp truncate.ts, with configurable character budgets.
 */

const CHARS_PER_TOKEN = 4
const MAX_TOKENS = 6000
const DEFAULT_MAX_CHARS = MAX_TOKENS * CHARS_PER_TOKEN
const TRUNCATION_MARKER = '--- TRUNCATED ---'
/**
 * The least a string or array is worth keeping at (see `floorSize`). A value
 * that would get fewer serialized characters than this is dropped in favour of
 * its siblings rather than reduced to a bare marker.
 */
const MIN_SLOT = 128
/**
 * Guards in front of structural shrinking. Shrinking walks the whole parsed
 * value, and the old implementation re-serialized every subtree at every
 * level, so a few hundred levels of nesting around a multi-megabyte string
 * blocked the event loop for seconds to minutes. Structural shrinking is
 * now skipped (the compact text is sliced with the truncation marker
 * instead) when the compact form is enormous relative to the budget, or
 * when the value is too deep / has too many nodes to walk safely.
 */
// Sizes are memoized, so shrinking is linear in the input; the size guard
// only has to stop multi-megabyte parses. It must stay well above real
// results such as the whole management catalog (~600 KB), which agents rely
// on getting back as valid JSON.
const STRUCTURAL_SHRINK_MULTIPLE = 16
const STRUCTURAL_SHRINK_MIN_CHARS = 8 * 1024 * 1024
const MAX_STRUCTURAL_DEPTH = 256
const MAX_STRUCTURAL_NODES = 100_000

function structuralShrinkLimit(maxChars: number): number {
  return Math.max(STRUCTURAL_SHRINK_MIN_CHARS, maxChars * STRUCTURAL_SHRINK_MULTIPLE)
}

/** Iterative depth/node-count check; true when structural shrinking is unsafe. */
function exceedsStructuralBudget(value: Json): boolean {
  let nodes = 0
  const stack: Array<{ value: Json; depth: number }> = [{ value, depth: 1 }]
  while (stack.length > 0) {
    const { value: current, depth } = stack.pop()!
    nodes += 1
    if (nodes > MAX_STRUCTURAL_NODES || depth > MAX_STRUCTURAL_DEPTH) return true
    if (Array.isArray(current)) {
      for (const child of current) stack.push({ value: child, depth: depth + 1 })
    } else if (typeof current === 'object' && current !== null) {
      for (const child of Object.values(current)) stack.push({ value: child, depth: depth + 1 })
    }
  }
  return false
}

/** Renders a tool's result value as the text content sent to the MCP client. */
type Json = string | number | boolean | null | Array<Json> | { [key: string]: Json }

/**
 * Render a tool result as text capped at ~6,000 tokens.
 *
 * A value within the cap is pretty-printed, or compact when only the
 * indentation pushes it over. Oversized JSON, whether a value or a string that
 * holds a JSON object or array, is shrunk structurally and returned as compact
 * JSON that fits. Other oversized text is sliced and followed by a notice with
 * the original size, so the agent knows to narrow its request.
 */
export function truncateResponse(content: unknown, maxChars = DEFAULT_MAX_CHARS): string {
  if (typeof content === 'string') {
    if (content.length <= maxChars) {
      return content
    }
    // Enormous JSON text is sliced as text rather than parsed and walked:
    // parse+shrink of a multi-megabyte document is the blocking case.
    if (content.length > structuralShrinkLimit(maxChars)) {
      return truncateText(content, maxChars)
    }
    const json = parseJsonContainer(content)
    if (json === undefined) return truncateText(content, maxChars)
    return exceedsStructuralBudget(json)
      ? truncateText(content, maxChars)
      : shrinkToText(json, maxChars)
  }

  const compact: string | undefined = JSON.stringify(content)
  if (compact === undefined) {
    return String(content)
  }
  // Re-parse so `toJSON` and `undefined` members are seen the way they serialize.
  if (compact.length > maxChars) {
    if (compact.length > structuralShrinkLimit(maxChars)) {
      return truncateText(compact, maxChars)
    }
    const parsed = JSON.parse(compact) as Json
    return exceedsStructuralBudget(parsed)
      ? truncateText(compact, maxChars)
      : shrinkToText(parsed, maxChars)
  }

  const pretty = JSON.stringify(content, null, 2)
  return pretty.length <= maxChars ? pretty : compact
}

function truncateText(text: string, maxChars: number): string {
  const estimatedTokens = Math.ceil(text.length / CHARS_PER_TOKEN)
  const notice = `\n\n${TRUNCATION_MARKER}\nResponse was ~${estimatedTokens.toLocaleString()} tokens. Use more specific queries to reduce response size.`
  // The notice counts against the budget so the result never exceeds it.
  return `${text.slice(0, Math.max(0, maxChars - notice.length))}${notice}`
}

/** Parse text holding a JSON object or array. Anything else is plain text. */
function parseJsonContainer(text: string): Json | undefined {
  if (!/^\s*[[{]/.test(text)) {
    return undefined
  }
  try {
    return JSON.parse(text) as Json
  } catch {
    return undefined
  }
}

function shrinkToText(value: Json, maxChars: number): string {
  return JSON.stringify(shrink(newShrinkContext(), value, maxChars))
}

// ---------------------------------------------------------------------------
// Structural shrinking
// ---------------------------------------------------------------------------
//
// Every `shrink*` below returns a value whose compact serialization fits the
// budget it was given, provided the budget can hold an empty container (2
// chars). A container gives each child at least its floor, then shares what is
// left by water-filling: small children keep their full size and the largest
// absorb the cut. Children are only dropped when their floors cannot fit.
// Arrays drop from the tail (order carries meaning); objects drop their
// largest values first (keys are all meaningful).

/**
 * Per-call memo for subtree sizes. Container sizes are computed bottom-up
 * exactly once (each child size summed into its parent), so the large leaf
 * under hundreds of nested containers is measured once, not re-serialized
 * once per ancestor. Large string sizes are memoized by value for the same
 * reason. A fresh context per top-level shrink keeps this single-threaded
 * memo from retaining anything between calls.
 */
interface ShrinkContext {
  containerSizes: WeakMap<object, number>
  stringSizes: Map<string, number>
}

function newShrinkContext(): ShrinkContext {
  return { containerSizes: new WeakMap(), stringSizes: new Map() }
}

/** Serialized size in characters (compact JSON). */
function size(ctx: ShrinkContext, value: Json): number {
  if (typeof value === 'string') {
    const cached = ctx.stringSizes.get(value)
    if (cached !== undefined) return cached
    const computed = JSON.stringify(value).length
    // Only large strings are worth a map entry; small ones are cheap to
    // measure and numerous.
    if (value.length > 64) ctx.stringSizes.set(value, computed)
    return computed
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)?.length ?? 0
  }
  const cached = ctx.containerSizes.get(value)
  if (cached !== undefined) return cached
  let total = 2
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      total += size(ctx, item) + (index > 0 ? 1 : 0)
    })
  } else {
    Object.entries(value).forEach(([key, child], index) => {
      total += keyCost(ctx, key) + size(ctx, child) + (index > 0 ? 1 : 0)
    })
  }
  ctx.containerSizes.set(value, total)
  return total
}

/** Characters a container spends on brackets and commas for `count` children. */
function skeleton(count: number): number {
  return 2 + Math.max(0, count - 1)
}

/** Characters an object entry spends on its quoted key and colon. */
function keyCost(ctx: ShrinkContext, key: string): number {
  return size(ctx, key) + 1
}

function sum(values: Array<number>): number {
  return values.reduce((total, value) => total + value, 0)
}

/** Only strings and containers can give up characters; scalars are atomic. */
function shrinkable(value: Json): boolean {
  return typeof value === 'string' || (typeof value === 'object' && value !== null)
}

/**
 * The least budget a value is kept at when room is short; a scalar must fit
 * whole. The floor never exceeds half the container's own budget, so tiny
 * budgets still keep something rather than nothing.
 */
function floorSize(ctx: ShrinkContext, value: Json, maxChars: number): number {
  const full = size(ctx, value)
  return shrinkable(value) ? Math.min(full, MIN_SLOT, Math.max(2, Math.floor(maxChars / 2))) : full
}

/**
 * The least budget that keeps every object key inside `value`. Strings and
 * arrays inside may still be clipped to their `floorSize`, but no object loses
 * an entry.
 */
function keyFloor(ctx: ShrinkContext, value: Json, maxChars: number): number {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return floorSize(ctx, value, maxChars)
  }
  const entries = Object.entries(value)
  return (
    skeleton(entries.length) +
    sum(entries.map(([k, v]) => keyCost(ctx, k) + keyFloor(ctx, v, maxChars)))
  )
}

function shrink(ctx: ShrinkContext, value: Json, maxChars: number): Json {
  if (size(ctx, value) <= maxChars) {
    return value
  }
  if (typeof value === 'string') {
    return shrinkString(ctx, value, maxChars)
  }
  if (Array.isArray(value)) {
    return shrinkArray(ctx, value, maxChars)
  }
  if (typeof value === 'object' && value !== null) {
    return shrinkObject(ctx, value, maxChars)
  }
  return value
}

function shrinkString(ctx: ShrinkContext, value: string, maxChars: number): string {
  const suffix = ` ${TRUNCATION_MARKER} ${value.length.toLocaleString()} chars`
  let keep = Math.max(0, maxChars - suffix.length - 2)
  let out = value.slice(0, keep) + suffix
  // Escapes inflate the serialized form; back off until it fits.
  while (keep > 0 && size(ctx, out) > maxChars) {
    keep = Math.max(0, keep - (size(ctx, out) - maxChars))
    out = value.slice(0, keep) + suffix
  }
  // No room for a prefix and the size note: keep as much of the marker as fits.
  return size(ctx, out) <= maxChars ? out : TRUNCATION_MARKER.slice(0, Math.max(0, maxChars - 2))
}

/**
 * Split `available` characters across children: each gets its floor, then the
 * rest is water-filled over what each still wants, smallest want first, so
 * every child either reaches its full size or takes an equal share of what is
 * left. Requires `available >= Σ floors`.
 */
function allocate(sizes: Array<number>, floors: Array<number>, available: number): Array<number> {
  const allocation = [...floors]
  const wants = sizes.map((full, i) => full - floors[i]!)
  const order = wants.map((_, i) => i).sort((a, b) => wants[a]! - wants[b]!)
  let remaining = available - sum(floors)
  let count = order.length
  for (const i of order) {
    const extra = Math.min(wants[i]!, Math.floor(remaining / count))
    allocation[i]! += extra
    remaining -= extra
    count--
  }
  return allocation
}

const marker = (dropped: number) => `${TRUNCATION_MARKER} ${dropped.toLocaleString()} more items`

function shrinkArray(ctx: ShrinkContext, items: Array<Json>, maxChars: number): Array<Json> {
  // Items keep every key, so a list of records keeps whole records from the
  // start rather than every record cut down to a few fields.
  const floors = items.map((item) => keyFloor(ctx, item, maxChars))

  let keep = items.length
  if (sum(floors) + skeleton(keep) > maxChars) {
    // Keep the longest prefix whose floors fit beside a tail marker (sized for
    // the largest possible count, so the real one always fits).
    let used = skeleton(0) + size(ctx, marker(items.length)) + 1
    keep = 0
    while (keep < items.length && used + floors[keep]! + 1 <= maxChars) {
      used += floors[keep]! + 1
      keep++
    }
    // The next item cannot keep all its keys. Keep it cut down anyway when
    // nothing else fit or a quarter of the budget would otherwise go unused.
    const room = maxChars - used - 1
    const cutDown = floorSize(ctx, items[keep]!, maxChars)
    if ((keep === 0 || room >= maxChars / 4) && cutDown <= room) {
      floors[keep]! = cutDown
      keep++
    }
  }

  const kept = items.slice(0, keep)
  const dropped = items.length - keep
  const tail = dropped > 0 ? size(ctx, marker(dropped)) + (keep > 0 ? 1 : 0) : 0
  const allocation = allocate(
    kept.map((item) => size(ctx, item)),
    floors.slice(0, keep),
    maxChars - skeleton(keep) - tail
  )
  const out = kept.map((item, i) => shrink(ctx, item, allocation[i]!))
  if (dropped > 0 && size(ctx, [...out, marker(dropped)]) <= maxChars) {
    out.push(marker(dropped))
  }
  return out
}

function shrinkObject(
  ctx: ShrinkContext,
  value: { [key: string]: Json },
  maxChars: number
): { [key: string]: Json } {
  const entries = Object.entries(value)
  const valueSizes = entries.map(([, v]) => size(ctx, v))

  // Every key fits: keep them all and share the rest. `Object.fromEntries`
  // keeps a `__proto__` key as data, where assignment would not.
  const keyFloors = entries.map(([, v]) => keyFloor(ctx, v, maxChars))
  const fixed = skeleton(entries.length) + sum(entries.map(([k]) => keyCost(ctx, k)))
  if (fixed + sum(keyFloors) <= maxChars) {
    const allocation = allocate(valueSizes, keyFloors, maxChars - fixed)
    return Object.fromEntries(entries.map(([k, v], i) => [k, shrink(ctx, v, allocation[i]!)]))
  }

  // The marker entry must not shadow a real key.
  let markerKey = TRUNCATION_MARKER
  while (Object.hasOwn(value, markerKey)) {
    markerKey += ' '
  }
  const floors = entries.map(([k, v]) => keyCost(ctx, k) + floorSize(ctx, v, maxChars))
  const noteFloor = (chars: number) =>
    Math.min(chars, MIN_SLOT, Math.max(2, Math.floor(maxChars / 2)))

  // Drop the largest values first, only until the rest fit at their
  // `floorSize`. Costs are tracked incrementally so a wide object stays linear
  // in its key count; the marker note's cost is derived from the omitted names.
  const byValueSize = entries.map((_, i) => i).sort((a, b) => valueSizes[b]! - valueSizes[a]!)
  const dropped = new Set<number>()
  let present = entries.length
  let floorsSum = sum(floors)
  let namesLength = 0
  const noteLength = () =>
    `${dropped.size.toLocaleString()} keys omitted: `.length + namesLength + 2 * (dropped.size - 1)
  const cost = () => {
    const marker = dropped.size > 0 ? keyCost(ctx, markerKey) + noteFloor(noteLength() + 2) : 0
    return skeleton(present + (dropped.size > 0 ? 1 : 0)) + floorsSum + marker
  }
  for (const i of byValueSize) {
    if (cost() <= maxChars) {
      break
    }
    dropped.add(i)
    present--
    floorsSum -= floors[i]!
    namesLength += size(ctx, entries[i]![0]) - 2
  }

  const kept = entries.filter((_, i) => !dropped.has(i))
  const omitted = [...dropped].sort((a, b) => a - b).map((i) => entries[i]![0])
  const note = `${omitted.length.toLocaleString()} keys omitted: ${omitted.join(', ')}`
  if (cost() > maxChars) {
    // Not even the marker fits at its floor: keep as much of it as there is
    // room for, or nothing.
    const room = maxChars - 2 - keyCost(ctx, markerKey)
    return room >= 2 ? { [markerKey]: shrink(ctx, note, room) } : {}
  }
  const all: Array<[string, Json]> = [...kept]
  if (omitted.length > 0) {
    all.push([markerKey, note])
  }
  const values = all.map(([, v]) => v)
  // The note is shrunk like any other value, so it can never overshoot.
  const allocation = allocate(
    values.map((v) => size(ctx, v)),
    values.map((v) => floorSize(ctx, v, maxChars)),
    maxChars - skeleton(all.length) - sum(all.map(([k]) => keyCost(ctx, k)))
  )
  return Object.fromEntries(all.map(([k, v], i) => [k, shrink(ctx, v, allocation[i]!)]))
}
