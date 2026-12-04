import { newQuickJSWASMModule, shouldInterruptAfterDeadline } from 'quickjs-emscripten'
import type { QuickJSContext, QuickJSHandle } from 'quickjs-emscripten'

export class SandboxError extends Error {}

export interface ManagementApiRequest {
  method?: string
  path: string
  query?: Record<string, unknown>
  body?: unknown
  formData?: Record<string, string>
  headers?: Record<string, string>
}

export interface SandboxRunOptions {
  code: string
  timeoutMs: number
  memoryBytes?: number
  catalogJson?: string
  openflareRequest?: (request: ManagementApiRequest) => Promise<unknown>
  globals?: Record<string, unknown>
}

interface HeldHandle {
  alive?: boolean
  dispose?: () => void
}

const MAX_PENDING_HOST_OPERATIONS = 128

const RESULT_PRELUDE = `
function __bytesToBase64(bytes) {
  var alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  var out = ''
  for (var i = 0; i < bytes.length; i += 3) {
    var b0 = bytes[i]
    var b1 = i + 1 < bytes.length ? bytes[i + 1] : 0
    var b2 = i + 2 < bytes.length ? bytes[i + 2] : 0
    var n = (b0 << 16) | (b1 << 8) | b2
    out += alphabet[(n >> 18) & 63] + alphabet[(n >> 12) & 63]
    out += i + 1 < bytes.length ? alphabet[(n >> 6) & 63] : '='
    out += i + 2 < bytes.length ? alphabet[n & 63] : '='
  }
  return out
}
function __encodeResult(value, seen) {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined
  if (typeof value === 'bigint') return value.toString()
  if (value === null || typeof value !== 'object') return value
  if (!seen) seen = []
  if (seen.indexOf(value) >= 0) return '[circular reference]'
  seen.push(value)
  try {
    if (value instanceof ArrayBuffer) {
      return { __type: 'ArrayBuffer', byteLength: value.byteLength, base64: __bytesToBase64(new Uint8Array(value)) }
    }
    if (ArrayBuffer.isView(value)) {
      var bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      return { __type: value.constructor && value.constructor.name || 'TypedArray', byteLength: value.byteLength, base64: __bytesToBase64(bytes) }
    }
    if (Array.isArray(value)) {
      return value.map(function (entry) { return __encodeResult(entry, seen) })
    }
    var proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      if (value instanceof Error) return { name: value.name, message: value.message }
      return '[unserializable ' + (value.constructor && value.constructor.name || 'object') + ']'
    }
    var out = {}
    for (var key of Object.keys(value)) {
      var encoded = __encodeResult(value[key], seen)
      if (encoded !== undefined) out[key] = encoded
    }
    return out
  } finally {
    seen.pop()
  }
}
`

const disposeHandle = (handle: unknown): void => {
  const disposable = handle as HeldHandle | null | undefined
  if (disposable && disposable.alive !== false && typeof disposable.dispose === 'function') {
    disposable.dispose()
  }
}

function formatSandboxError(context: QuickJSContext, errorHandle: QuickJSHandle): string {
  const error = context.dump(errorHandle)
  if (error && typeof error === 'object') {
    const name = 'name' in error ? String((error as { name?: unknown }).name) : 'Error'
    const message =
      'message' in error ? String((error as { message?: unknown }).message) : JSON.stringify(error)
    return `${name}: ${message}`
  }
  return String(error)
}

interface SandboxResultHandles {
  value?: QuickJSHandle
  error?: QuickJSHandle
}

/**
 * Return the successful handle owned by a QuickJS result, or throw after
 * disposing both result handles. QuickJS result objects are ownership-transfer
 * containers: leaking the error branch leaves objects allocated when the sync
 * runtime is freed.
 */
function unwrapSandboxResult(context: QuickJSContext, result: SandboxResultHandles): QuickJSHandle {
  if (result.error) {
    const message = formatSandboxError(context, result.error)
    disposeHandle(result.error)
    disposeHandle(result.value)
    throw new SandboxError(message)
  }
  disposeHandle(result.error)
  if (!result.value) throw new SandboxError('sandbox evaluation produced no result')
  return result.value
}

function disposeResultHandles(result: SandboxResultHandles): void {
  disposeHandle(result.value)
  disposeHandle(result.error)
}

const yieldToHostEventLoop = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve)
  })

function marshalValue(
  context: QuickJSContext,
  value: unknown,
  depth = 0,
  seen = new Set<object>()
): QuickJSHandle {
  if (value === undefined || value === null)
    return value === undefined ? context.undefined : context.null
  if (typeof value === 'number') return context.newNumber(value)
  if (typeof value === 'string') return context.newString(value)
  if (typeof value === 'boolean') return value ? context.true : context.false
  if (typeof value === 'bigint') return context.newString(String(value))
  if (typeof value !== 'object' || depth > 8) return context.undefined
  if (seen.has(value)) return context.undefined
  seen.add(value)
  if (Array.isArray(value)) {
    const array = context.newArray()
    value.forEach((entry, index) => {
      const child = marshalValue(context, entry, depth + 1, seen)
      context.setProp(array, String(index), child)
      disposeHandle(child)
    })
    seen.delete(value)
    return array
  }
  const object = context.newObject()
  for (const [key, entry] of Object.entries(value)) {
    const child = marshalValue(context, entry, depth + 1, seen)
    context.setProp(object, key, child)
    disposeHandle(child)
  }
  seen.delete(value)
  return object
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new SandboxError(message)), timeoutMs + 20)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Run the model's async arrow function in a fresh QuickJS WASM isolate.
 *
 * There is deliberately no ambient `require`, `process`, filesystem or network
 * object in this VM. The only optional privileged capability is the explicit
 * `openflare.request` host bridge, whose validation/authorization lives in the
 * parent process rather than in guest-provided code.
 */
export async function runInQuickJsSandbox(options: SandboxRunOptions): Promise<unknown> {
  if (typeof options.code !== 'string' || !options.code.trim()) {
    throw new SandboxError('code must be a non-empty JavaScript async function expression')
  }
  if (options.code.length > 64 * 1024)
    throw new SandboxError('code exceeds the 64 KiB sandbox limit')

  const quickjs = await newQuickJSWASMModule()
  const context: QuickJSContext = quickjs.newContext()
  const runtime = context.runtime
  runtime.setMemoryLimit(options.memoryBytes ?? 32 * 1024 * 1024)
  runtime.setMaxStackSize(512 * 1024)
  const deadline = Date.now() + options.timeoutMs
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline))

  // Host-backed QuickJS promises can resolve after the guest's outer promise
  // has already settled (for example when guest code deliberately does not
  // await a request). Track their settlement so context disposal never races
  // a host -> VM callback. Every bridge operation is bounded by `deadline`, so
  // this drain is short and cannot become a second unbounded execution window.
  const pendingSettlements = new Set<Promise<void>>()
  let pumpScheduled = false
  const pumpPendingJobs = (): void => {
    if (!context.alive) return
    const jobs = runtime.executePendingJobs()
    disposeHandle(jobs.error)
  }
  const schedulePump = (): void => {
    if (pumpScheduled) return
    pumpScheduled = true
    queueMicrotask(() => {
      pumpScheduled = false
      pumpPendingJobs()
    })
  }
  const trackSettlement = (settled: Promise<void>): void => {
    pendingSettlements.add(settled)
    void settled.then(() => {
      pendingSettlements.delete(settled)
      schedulePump()
    })
  }
  const promiseHandle = (operation: Promise<QuickJSHandle>): QuickJSHandle => {
    // Host timers/deferreds live outside the VM memory limit. Cap concurrent
    // bridge operations so fire-and-forget guest loops cannot turn the host
    // process into the unbounded resource sink.
    if (pendingSettlements.size >= MAX_PENDING_HOST_OPERATIONS) {
      throw new SandboxError('too many concurrent sandbox host operations')
    }
    const deferred = context.newPromise()
    const settled = (async (): Promise<void> => {
      try {
        const value = await operation
        try {
          deferred.resolve(value)
        } catch {
          // If the runtime is already interrupted, the outer execution is on
          // its timeout path. The settlement still has to complete so cleanup
          // can dispose the context instead of waiting forever.
        } finally {
          disposeHandle(value)
        }
      } catch (error) {
        let errorHandle: QuickJSHandle | undefined
        try {
          errorHandle = context.newError(error instanceof Error ? error : new Error(String(error)))
          deferred.reject(errorHandle)
        } catch {
          // Same lifecycle reasoning as the resolve path above.
        } finally {
          disposeHandle(errorHandle)
        }
      }
    })()
    trackSettlement(settled)
    return deferred.handle
  }

  const drainPendingSettlements = async (): Promise<void> => {
    // Every settlement is already bounded by the execution deadline. Pump the
    // VM after each batch and yield once so native promise observers have a
    // chance to consume or dispose their result handles before context disposal.
    while (pendingSettlements.size > 0) {
      await Promise.all([...pendingSettlements])
      pumpPendingJobs()
      await yieldToHostEventLoop()
    }
    pumpPendingJobs()
    await yieldToHostEventLoop()
  }

  try {
    const consoleHandle = context.newObject()
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      const fn = context.newFunction(level, () => context.undefined)
      context.setProp(consoleHandle, level, fn)
      fn.dispose()
    }
    context.setProp(context.global, 'console', consoleHandle)
    consoleHandle.dispose()

    // A bounded cooperative sleep is useful for polling management operations.
    // It is promise-based like the rest of the bridge: guest code uses
    // `await sleep(ms)` and cannot sleep beyond the sandbox deadline.
    const sleepFn = context.newFunction('sleep', (msHandle: QuickJSHandle) => {
      const requested = Math.max(0, Math.min(2000, Number(context.dump(msHandle)) || 0))
      const milliseconds = Math.min(requested, Math.max(0, deadline - Date.now()))
      const operation = new Promise<QuickJSHandle>((resolve) => {
        setTimeout(() => resolve(context.undefined), milliseconds)
      })
      return promiseHandle(operation)
    })
    context.setProp(context.global, 'sleep', sleepFn)
    sleepFn.dispose()

    if (options.catalogJson !== undefined) {
      const catalogJson = context.newString(options.catalogJson)
      context.setProp(context.global, '__CATALOG_JSON', catalogJson)
      catalogJson.dispose()
      const setup = context.evalCode('spec = JSON.parse(__CATALOG_JSON); undefined')
      disposeHandle(unwrapSandboxResult(context, setup))
    }

    if (options.openflareRequest) {
      const hostRequest = options.openflareRequest
      const requestHost = (requestHandle: QuickJSHandle) => {
        const remaining = deadline - Date.now()
        if (remaining <= 0) throw new SandboxError('sandbox execution timed out')
        const request = context.dump(requestHandle) as ManagementApiRequest
        const operation = (async () => {
          const result = await withTimeout(
            hostRequest(request),
            remaining,
            'management API request timed out'
          )
          return marshalValue(context, result)
        })()
        return promiseHandle(operation)
      }
      const bridgeFn = context.newFunction('__openflare_request', requestHost)
      context.setProp(context.global, '__openflare_request', bridgeFn)
      bridgeFn.dispose()
      const bridgeSetup = context.evalCode(
        'openflare = Object.freeze({ request: function (request) { return __openflare_request(request) } }); undefined'
      )
      disposeHandle(unwrapSandboxResult(context, bridgeSetup))
    }

    for (const [name, value] of Object.entries(options.globals ?? {})) {
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) continue
      const handle = marshalValue(context, value)
      context.setProp(context.global, name, handle)
      disposeHandle(handle)
    }

    const wrappedCode = `
${RESULT_PRELUDE}
(async () => {
  const __candidate = (${options.code});
  if (typeof __candidate !== 'function') throw new TypeError('code must evaluate to a function')
  return __encodeResult(await __candidate())
})()
`
    const evaluationValue = unwrapSandboxResult(
      context,
      context.evalCode(wrappedCode, 'mcp-user-code.js')
    )
    try {
      const settledPromise = context.resolvePromise(evaluationValue)
      let abandonSettledResult = false
      let settledResult: SandboxResultHandles | undefined
      let notifySettled!: () => void
      const settledSignal = new Promise<void>((resolve) => {
        notifySettled = resolve
      })
      void settledPromise.then((settled) => {
        if (abandonSettledResult) {
          disposeResultHandles(settled)
          return
        }
        settledResult = settled
        notifySettled()
      })
      pumpPendingJobs()
      let settled: SandboxResultHandles
      try {
        await withTimeout(
          settledSignal,
          Math.max(1, deadline - Date.now()),
          'sandbox execution timed out'
        )
      } catch (error) {
        abandonSettledResult = true
        if (settledResult) {
          disposeResultHandles(settledResult)
          settledResult = undefined
        }
        throw error
      }
      if (!settledResult) throw new SandboxError('sandbox execution produced no result')
      settled = settledResult
      const settledValue = unwrapSandboxResult(context, settled)
      try {
        return context.dump(settledValue)
      } catch (error) {
        throw new SandboxError(error instanceof Error ? error.message : String(error))
      } finally {
        disposeHandle(settledValue)
      }
    } finally {
      disposeHandle(evaluationValue)
    }
  } finally {
    try {
      await drainPendingSettlements()
    } finally {
      context.dispose()
    }
  }
}
