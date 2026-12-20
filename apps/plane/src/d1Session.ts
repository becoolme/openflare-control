import { z } from 'zod'

/** Upper bound for a D1 session constraint or bookmark token. Matches the
 *  runtime's opaque session token header contract (x-cf-d1-session-commit-token)
 *  and the time-travel bookmark bound. */
export const D1_SESSION_TOKEN_MAX_LENGTH = 512

/** Visible ASCII without whitespace or control characters: the token may be
 *  forwarded verbatim as an HTTP header to of-sql, so whitespace/CRLF is
 *  rejected at every plane boundary. Bookmarks are otherwise opaque; the
 *  runtime validates their signature and commit position. */
export function isD1SessionToken(value: string): boolean {
  if (value.length < 1 || value.length > D1_SESSION_TOKEN_MAX_LENGTH) return false
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 0x21 || code > 0x7e) return false
  }
  return true
}

/** A D1 session constraint (`first-primary` / `first-unconstrained`) or an
 *  opaque signed bookmark returned by an earlier query operation. */
export const d1SessionConstraint = z
  .string()
  .min(1)
  .max(D1_SESSION_TOKEN_MAX_LENGTH)
  .refine(isD1SessionToken, {
    message: 'session must be first-primary, first-unconstrained, or a bookmark token',
  })
