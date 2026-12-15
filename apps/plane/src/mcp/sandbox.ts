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
  /**
   * Receives an `AbortSignal` that fires when the sandbox deadline passes
   * (or when `signal` below aborts), so an in-flight management dispatch is
   * actually cancelled at the deadline instead of being abandoned by a
   * race and committing after the agent was told it timed out.
   */
  openflareRequest?: (request: ManagementApiRequest, signal: AbortSignal) => Promise<unknown>
  globals?: Record<string, unknown>
  /** External cancellation (for example the HTTP client disconnecting).
   * Firing it aborts the deadline signal handed to host operations and
   * interrupts guest execution, instead of running to the deadline. */
  signal?: AbortSignal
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

/** The `SandboxError` an aborted signal surfaces as inside the sandbox. */
function abortError(signal: AbortSignal): SandboxError {
  const reason = (signal as { reason?: unknown }).reason
  if (reason instanceof SandboxError) return reason
  if (reason instanceof Error && reason.name === 'TimeoutError') {
    return new SandboxError('sandbox execution timed out')
  }
  return new SandboxError('sandbox execution aborted')
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
  signal?: AbortSignal
): Promise<T> {
  // Racing alone abandons the underlying promise; the optional signal lets
  // callers also cancel the work itself. The race remains as the backstop
  // for hosts that ignore their signal.
  if (signal?.aborted) throw abortError(signal)
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    const competitors: Array<Promise<T>> = [
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new SandboxError(message)), timeoutMs + 20)
      }),
    ]
    if (signal) {
      competitors.push(
        new Promise<T>((_resolve, reject) => {
          onAbort = () => reject(abortError(signal))
          signal.addEventListener('abort', onAbort, { once: true })
        })
      )
    }
    return await Promise.race(competitors)
  } finally {
    if (timer) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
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
  // One controller for the whole execution: it fires at the sandbox
  // deadline, and also when the caller's signal (HTTP disconnect) fires.
  // Host bridge operations receive this signal, so a management request
  // started near the deadline is cancelled with the execution instead of
  // outliving the reported timeout and committing a duplicate operation.
  const deadlineController = new AbortController()
  const deadlineTimer = setTimeout(
    () => {
      deadlineController.abort(new SandboxError('sandbox execution timed out'))
    },
    Math.max(0, options.timeoutMs)
  )
  deadlineTimer.unref?.()
  const forwardExternalAbort = () => {
    deadlineController.abort(options.signal?.reason)
  }
  if (options.signal) {
    if (options.signal.aborted) forwardExternalAbort()
    else options.signal.addEventListener('abort', forwardExternalAbort, { once: true })
  }
  const interruptAtDeadline = shouldInterruptAfterDeadline(deadline)
  runtime.setInterruptHandler(
    (rt) => deadlineController.signal.aborted || Boolean(interruptAtDeadline(rt))
  )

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
    // A caller that already gave up (or a zero budget) must not execute any
    // guest code at all — in particular no management dispatch may start.
    if (deadlineController.signal.aborted) throw abortError(deadlineController.signal)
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
      const operation = new Promise<QuickJSHandle>((resolve, reject) => {
        if (deadlineController.signal.aborted) {
          reject(abortError(deadlineController.signal))
          return
        }
        const onAbort = () => {
          clearTimeout(timer)
          reject(abortError(deadlineController.signal))
        }
        const timer = setTimeout(() => {
          deadlineController.signal.removeEventListener('abort', onAbort)
          resolve(context.undefined)
        }, milliseconds)
        deadlineController.signal.addEventListener('abort', onAbort, { once: true })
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
        if (deadlineController.signal.aborted) {
          throw abortError(deadlineController.signal)
        }
        if (remaining <= 0) throw new SandboxError('sandbox execution timed out')
        const request = context.dump(requestHandle) as ManagementApiRequest
        const operation = (async () => {
          const result = await withTimeout(
            hostRequest(request, deadlineController.signal),
            remaining,
            'management API request timed out',
            deadlineController.signal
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
          'sandbox execution timed out',
          deadlineController.signal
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
    clearTimeout(deadlineTimer)
    options.signal?.removeEventListener('abort', forwardExternalAbort)
    try {
      await drainPendingSettlements()
    } finally {
      context.dispose()
    }
  }
}
