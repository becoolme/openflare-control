import { createHash, timingSafeEqual } from 'node:crypto'

export function createBearerTokenMatcher(token) {
  const expected = createHash('sha256').update(`Bearer ${token}`).digest()
  return (authorization) => {
    if (typeof authorization !== 'string' || authorization.length === 0) return false
    const presented = createHash('sha256').update(authorization).digest()
    return timingSafeEqual(presented, expected)
  }
}
