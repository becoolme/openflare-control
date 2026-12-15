/**
 * Console user passwords (multi-user sign-in, phase 1).
 *
 * Passwords are hashed with scrypt from `node:crypto`, so the plane needs no
 * native dependency. The stored string is self-describing:
 *
 *   scrypt$<log2 N>$<r>$<p>$<salt base64url>$<hash base64url>
 *
 * so the cost can be raised later and old hashes still verify. Verification
 * runs the full KDF even for an unknown login ({@link burnPasswordCheck}), so
 * timing does not reveal which logins hold a password.
 */
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { OfControlError } from 'openflare-control'

const LOG_N = 15
const R = 8
const P = 1
const KEY_LENGTH = 32
const SALT_LENGTH = 16
/** scrypt needs 128 * N * r bytes; leave headroom over Node's 32 MiB default. */
const MAX_MEMORY = 64 * 1024 * 1024

export const PASSWORD_MIN_LENGTH = 12
export const PASSWORD_MAX_LENGTH = 1024

/**
 * Each derivation holds ~32 MiB and a libuv worker thread for tens of
 * milliseconds, and sign-in runs one for any login before the failure
 * limiter has counted anything. At most {@link MAX_RUNNING} run at once
 * (leaving the rest of the thread pool to file and DNS work), at most
 * {@link MAX_WAITING} more wait their turn, and beyond that callers get 429
 * instead of piling up memory and threads.
 */
const MAX_RUNNING = 2
const MAX_WAITING = 16
let running = 0
const waiting: Array<() => void> = []

async function acquireSlot(): Promise<void> {
  if (running < MAX_RUNNING) {
    running++
    return
  }
  if (waiting.length >= MAX_WAITING)
    throw new OfControlError(
      429,
      'Too many password checks in progress; try again shortly',
      'OF_PASSWORD_BUSY'
    )
  // The releasing caller hands its slot over, so `running` stays put.
  await new Promise<void>((resolve) => waiting.push(resolve))
}

function releaseSlot(): void {
  const next = waiting.shift()
  if (next) next()
  else running--
}

async function derive(
  password: string,
  salt: Buffer,
  logN: number,
  r: number,
  p: number
): Promise<Buffer> {
  await acquireSlot()
  try {
    return await deriveNow(password, salt, logN, r, p)
  } finally {
    releaseSlot()
  }
}

function deriveNow(
  password: string,
  salt: Buffer,
  logN: number,
  r: number,
  p: number
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password.normalize('NFKC'),
      salt,
      KEY_LENGTH,
      { N: 2 ** logN, r, p, maxmem: MAX_MEMORY },
      (error, key) => (error ? reject(error) : resolve(key))
    )
  })
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH)
  const key = await derive(password, salt, LOG_N, R, P)
  return ['scrypt', LOG_N, R, P, salt.toString('base64url'), key.toString('base64url')].join('$')
}

const FORMAT = /^scrypt\$(\d{1,2})\$(\d{1,2})\$(\d{1,2})\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const match = FORMAT.exec(stored)
  if (!match) return false
  const [logN, r, p] = [Number(match[1]), Number(match[2]), Number(match[3])]
  // Bounded so a corrupted row cannot ask for an absurd amount of memory:
  // past MAX_MEMORY scrypt would throw, so such a hash simply fails.
  if (logN < 10 || r < 1 || r > 16 || p < 1 || p > 4) return false
  if (128 * 2 ** logN * r >= MAX_MEMORY) return false
  const expected = Buffer.from(match[5]!, 'base64url')
  if (expected.length !== KEY_LENGTH) return false
  const actual = await derive(password, Buffer.from(match[4]!, 'base64url'), logN, r, p)
  return timingSafeEqual(actual, expected)
}

let burnHash: Promise<string> | undefined
/** Spend the same KDF time as a real check when there is no hash to test. */
export async function burnPasswordCheck(password: string): Promise<void> {
  // A failed first hash (busy) must not leave a rejected promise behind.
  burnHash ??= hashPassword(randomBytes(16).toString('hex')).catch((error: unknown) => {
    burnHash = undefined
    throw error
  })
  await verifyPassword(password, await burnHash)
}

/** Reasons a new password is refused, or null when it is acceptable. */
export function passwordProblem(password: string, login: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) return `Use at least ${PASSWORD_MIN_LENGTH} characters`
  if (password.length > PASSWORD_MAX_LENGTH) return 'Password is too long'
  if (password.toLowerCase().includes(login.toLowerCase()) && login.length >= 3)
    return 'The password must not contain the login'
  if (/^ofm_[0-9a-f]{64}$/.test(password)) return 'Choose a password, not a member credential'
  return null
}
