import { newAsyncContext, shouldInterruptAfterDeadline } from 'quickjs-emscripten'
import type { QuickJSAsyncContext, QuickJSContext, QuickJSHandle } from 'quickjs-emscripten'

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
  dispose?: () => void
}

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
  if (disposable && typeof disposable.dispose === 'function') disposable.dispose()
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

  const context: QuickJSAsyncContext = await newAsyncContext()
  const runtime = context.runtime
  runtime.setMemoryLimit(options.memoryBytes ?? 32 * 1024 * 1024)
  runtime.setMaxStackSize(512 * 1024)
  const deadline = Date.now() + options.timeoutMs
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline))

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
    const sleepHost = async (msHandle: QuickJSHandle) => {
      const milliseconds = Math.max(0, Math.min(2000, Number(context.dump(msHandle)) || 0))
      await new Promise((resolve) => setTimeout(resolve, milliseconds))
    }
    const sleepFn = context.newAsyncifiedFunction('sleep', sleepHost)
    context.setProp(context.global, 'sleep', sleepFn)
    sleepFn.dispose()

    if (options.catalogJson !== undefined) {
      const catalogJson = context.newString(options.catalogJson)
      context.setProp(context.global, '__CATALOG_JSON', catalogJson)
      catalogJson.dispose()
      const setup = context.evalCode('spec = JSON.parse(__CATALOG_JSON); undefined')
      if (setup.error) throw new SandboxError(formatSandboxError(context, setup.error))
      disposeHandle(setup.error)
      disposeHandle(setup.value)
    }

    if (options.openflareRequest) {
      const hostRequest = options.openflareRequest
      const requestHost = async (requestHandle: QuickJSHandle) => {
        const remaining = deadline - Date.now()
        if (remaining <= 0) throw new SandboxError('sandbox execution timed out')
        const request = context.dump(requestHandle) as ManagementApiRequest
        const result = await withTimeout(
          hostRequest(request),
          remaining,
          'management API request timed out'
        )
        return marshalValue(context, result)
      }
      const bridgeFn = context.newAsyncifiedFunction('__openflare_request', requestHost)
      context.setProp(context.global, '__openflare_request', bridgeFn)
      bridgeFn.dispose()
      const bridgeSetup = context.evalCode(
        'openflare = Object.freeze({ request: function (request) { return __openflare_request(request) } }); undefined'
      )
      if (bridgeSetup.error) throw new SandboxError(formatSandboxError(context, bridgeSetup.error))
      disposeHandle(bridgeSetup.error)
      disposeHandle(bridgeSetup.value)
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
    const evaluation = await withTimeout(
      context.evalCodeAsync(wrappedCode, 'mcp-user-code.js'),
      Math.max(1, deadline - Date.now()),
      'sandbox evaluation timed out'
    )
    if (evaluation.error) throw new SandboxError(formatSandboxError(context, evaluation.error))
    try {
      const settledPromise = context.resolvePromise(evaluation.value)
      runtime.executePendingJobs()
      const settled = await withTimeout(
        settledPromise,
        Math.max(1, deadline - Date.now()),
        'sandbox execution timed out'
      )
      if (settled.error) throw new SandboxError(formatSandboxError(context, settled.error))
      try {
        return context.dump(settled.value)
      } catch (error) {
        throw new SandboxError(error instanceof Error ? error.message : String(error))
      } finally {
        disposeHandle(settled.value)
        disposeHandle(settled.error)
      }
    } finally {
      disposeHandle(evaluation.value)
      disposeHandle(evaluation.error)
    }
  } finally {
    context.dispose()
  }
}
