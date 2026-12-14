/**
 * Minimal Node type surface used by this JavaScript app. The runner
 * intentionally has no external runtime or test dependency tree; these local
 * declarations exist only so `tsc --checkJs` remains a meaningful static gate.
 */

declare class Buffer extends Uint8Array {
  static from(data: string | Uint8Array | readonly number[], encoding?: string): Buffer
  static concat(chunks: readonly Uint8Array[]): Buffer
  static byteLength(data: string, encoding?: string): number
  static alloc(size: number, fill?: number): Buffer
  static isBuffer(data: unknown): data is Buffer
  copy(target: Uint8Array, targetStart?: number, sourceStart?: number, sourceEnd?: number): number
  equals(other: Uint8Array): boolean
  subarray(start?: number, end?: number): Buffer
  toString(encoding?: string): string
}

declare const process: {
  env: Record<string, string | undefined>
  pid: number
  execPath: string
  exitCode: number | undefined
  cwd(): string
  getuid?(): number
  getgid?(): number
  on(signal: string, listener: () => void): void
}

declare module 'node:fs' {
  export function readFileSync(path: string, encoding: 'utf8'): string
  export interface Statfs {
    blocks: number
    bsize: number
  }
  export function statfsSync(path: string): Statfs
  export interface Stats {
    isFile(): boolean
  }
  export function statSync(path: string): Stats
  export interface ReadStream {
    [Symbol.asyncIterator](): AsyncIterator<Buffer>
  }
  export function createReadStream(path: string, options?: { highWaterMark?: number }): ReadStream
}

declare module 'node:fs/promises' {
  export interface FileHandle {
    write(data: Uint8Array): Promise<unknown>
    writeFile(data: string | Uint8Array, encoding?: string): Promise<void>
    chmod(mode: number): Promise<void>
    sync(): Promise<void>
    close(): Promise<void>
  }
  export function open(path: string, flags: string, mode?: number): Promise<FileHandle>
  export function unlink(path: string): Promise<void>
  export function rename(oldPath: string, newPath: string): Promise<void>
  export function chmod(path: string, mode: number): Promise<void>
  export interface Dirent {
    name: string
    isDirectory(): boolean
    isFile(): boolean
    isSymbolicLink(): boolean
  }
  export function lstat(path: string): Promise<{
    isDirectory(): boolean
    isFile(): boolean
    isSymbolicLink(): boolean
    uid: number
    mode: number
    size: number
    dev: number
    ino: number
    blocks?: number
  }>
  export function mkdir(
    path: string,
    options?: { recursive?: boolean; mode?: number }
  ): Promise<unknown>
  export function mkdtemp(prefix: string): Promise<string>
  export function readdir(path: string): Promise<string[]>
  export function readdir(path: string, options: { withFileTypes: true }): Promise<Dirent[]>
  export function lchown(path: string, uid: number, gid: number): Promise<void>
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function readFile(path: string): Promise<Buffer>
  export function rm(
    path: string,
    options?: { recursive?: boolean; force?: boolean }
  ): Promise<void>
  export function writeFile(
    path: string,
    data: string | Uint8Array,
    options?: { mode?: number; flag?: string }
  ): Promise<void>
  export function stat(
    path: string
  ): Promise<{ isDirectory(): boolean; isFile(): boolean; mode: number; size: number; uid: number }>
  export function symlink(target: string, path: string, type?: string): Promise<void>
  export function link(existingPath: string, newPath: string): Promise<void>
  export function readlink(path: string): Promise<string>
  export function cp(
    src: string,
    dest: string,
    options?: { recursive?: boolean; verbatimSymlinks?: boolean }
  ): Promise<void>
}

declare module 'node:stream' {
  export class Writable {
    constructor(options?: {
      write?: (
        chunk: Uint8Array,
        encoding: string,
        callback: (error?: Error | null) => void
      ) => void
    })
  }
  export class Transform {
    constructor(options?: {
      transform?: (
        chunk: Uint8Array,
        encoding: string,
        callback: (error?: Error | null, data?: Uint8Array) => void
      ) => void
    })
    destroy(error?: Error): void
  }
  export class Readable {
    static from(iterable: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): Readable
  }
  export class PassThrough {
    [Symbol.asyncIterator](): AsyncIterator<Buffer>
    destroy(error?: Error): void
  }
}

declare module 'node:stream/promises' {
  export function pipeline(...streams: unknown[]): Promise<void>
}

declare module 'node:zlib' {
  import type { Transform } from 'node:stream'
  export function createGzip(options?: { level?: number; mtime?: number }): unknown
  export function createGunzip(): Transform
  export function gzipSync(data: Uint8Array, options?: { level?: number; mtime?: number }): Buffer
  export function gunzipSync(data: Uint8Array): Buffer
}

declare module 'node:os' {
  export function hostname(): string
  export function tmpdir(): string
}

declare module 'node:path' {
  export const sep: string
  export function basename(path: string): string
  export function dirname(path: string): string
  export function isAbsolute(path: string): boolean
  export function join(...parts: string[]): string
  export function resolve(...parts: string[]): string
}

declare module 'node:crypto' {
  export interface Hash {
    update(data: string | Uint8Array): Hash
    digest(encoding: 'hex'): string
  }
  export function createHmac(algorithm: string, key: string): Hash
  export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean
  export function createHash(algorithm: string): Hash
  export interface KeyObject {
    asymmetricKeyType?: string
    type: string
  }
  export interface Signer {
    update(data: string | Uint8Array): void
    end(): void
    sign(key: string | KeyObject): Uint8Array
  }
  export interface Verifier {
    update(data: string | Uint8Array): void
    end(): void
    verify(key: string | KeyObject, signature: Uint8Array): boolean
  }
  export function createPrivateKey(key: string | KeyObject): KeyObject
  export function createPublicKey(key: string | KeyObject): KeyObject
  export function createSign(algorithm: string): Signer
  export function createVerify(algorithm: string): Verifier
  export function generateKeyPairSync(
    type: 'rsa',
    options: {
      modulusLength: number
      publicKeyEncoding: { type: 'spki'; format: 'pem' }
      privateKeyEncoding: { type: 'pkcs8'; format: 'pem' }
    }
  ): { publicKey: string; privateKey: string }
  export function randomBytes(size: number): Buffer
}

declare module 'node:dns/promises' {
  export function lookup(
    hostname: string,
    options: { all: true; verbatim?: boolean }
  ): Promise<{ address: string; family: number }[]>
}

declare module 'node:tls' {
  // Node 22.19 / 24.5+; optional so callers keep the runtime feature check.
  export const getCACertificates: ((kind: 'default') => string[]) | undefined
  export const setDefaultCACertificates: ((certificates: string[]) => void) | undefined
}

declare module 'node:net' {
  export function isIP(input: string): 0 | 4 | 6
}

declare module 'node:https' {
  export interface HttpsRequest {
    on(event: 'error', listener: (error: Error) => void): void
    end(data?: string): void
    destroy(error?: Error): void
  }
  export interface HttpsResponse {
    statusCode?: number
    resume(): void
    on(event: 'end', listener: () => void): void
    on(event: 'error', listener: (error: Error) => void): void
    on(event: 'close', listener: () => void): void
  }
  export function request(
    url: URL,
    options: {
      method?: string
      agent?: false
      lookup?: (
        hostname: string,
        options: { all?: boolean },
        callback: (
          error: Error | null,
          address: string | { address: string; family: number }[],
          family?: number
        ) => void
      ) => void
      headers?: Record<string, string>
    },
    callback?: (response: HttpsResponse) => void
  ): HttpsRequest
}

declare module 'node:util' {
  export function inspect(value: unknown, options?: { breakLength?: number }): string
}

declare module 'node:child_process' {
  export function execFile(
    file: string,
    args: readonly string[],
    options: { cwd?: string; env?: Record<string, string | undefined>; timeout?: number },
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): void
  export interface ChildProcessWithoutNullStreams {
    stdin: {
      on(event: 'error', listener: (error: Error) => void): void
      end(data: string): void
    } | null
    stdout: {
      on(event: 'data', listener: (chunk: Uint8Array) => void): void
    }
    stderr: {
      on(event: 'data', listener: (chunk: Uint8Array) => void): void
    }
    kill(signal?: string): boolean
    on(event: 'error', listener: (error: Error) => void): void
    on(event: 'close', listener: (code: number | null, signal: string | null) => void): void
  }
  export function spawn(
    command: string,
    args: readonly string[],
    options: {
      cwd?: string
      env?: Record<string, string | undefined>
      shell?: false
      stdio?: ['ignore' | 'pipe', 'pipe', 'pipe']
      windowsHide?: boolean
    }
  ): ChildProcessWithoutNullStreams
}

declare module 'node:test' {
  export type TestBody = () => void | Promise<void>
  export interface TestContext {
    skip(message?: string): void
    after(fn: () => void | Promise<void>): void
  }
  export function test(name: string, body: (t: TestContext) => void | Promise<void>): void
  export function test(name: string, body: TestBody): void
  export function test(
    name: string,
    options: { skip?: string | boolean; timeout?: number },
    body: TestBody
  ): void
  export default test
}

declare module 'node:assert/strict' {
  const assert: {
    equal(actual: unknown, expected: unknown, message?: string): void
    notEqual(actual: unknown, expected: unknown, message?: string): void
    deepEqual(actual: unknown, expected: unknown, message?: string): void
    ok(value: unknown, message?: string): asserts value
    match(value: string, pattern: RegExp, message?: string): void
    doesNotMatch(value: string, pattern: RegExp, message?: string): void
    throws(
      body: () => unknown,
      pattern?: RegExp | ((error: unknown) => boolean),
      message?: string
    ): void
    rejects(
      body: Promise<unknown> | (() => Promise<unknown>),
      pattern?: RegExp | ((error: unknown) => boolean),
      message?: string
    ): Promise<void>
    fail(message?: string): never
  }
  export default assert
}

declare module 'node:http' {
  export interface IncomingMessage {
    method?: string
    url?: string
    headers: { authorization?: string }
  }
  export interface ServerResponse {
    setHeader(name: string, value: string): void
    writeHead(status: number, headers?: Record<string, string | number>): ServerResponse
    end(body?: string): void
  }
  export interface Server {
    listen(port: number, host: string): void
    close(callback?: (error?: Error) => void): void
    once(event: 'error', listener: (error: Error) => void): void
    once(event: 'listening', listener: () => void): void
    off(event: 'error', listener: (error: Error) => void): void
    off(event: 'listening', listener: () => void): void
    address(): { port: number; address: string; family: string } | string | null
    listening: boolean
    closeIdleConnections(): void
  }
  export function createServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Server
}
