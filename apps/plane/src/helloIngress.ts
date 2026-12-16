/**
 * Ingress resolution for the hello-world proof (hello.ts).
 *
 * The proof runs inside the plane container and invokes the worker through
 * the cell's tenant ingress. The old default, `http://of-host:8080`, only
 * resolves while of-host shares the plane's Docker bridge network. Under
 * the containers overlay of-host moves to the host network namespace, so
 * that name no longer resolves from the plane container (`ENOTFOUND
 * of-host`) even though the publication applied. The address that does
 * resolve from the plane is the one cell-init registered for the cell —
 * the compose bridge gateway under the containers overlay, `of-host:8080`
 * otherwise — so the proof resolves its ingress from the cell endpoint
 * registry instead of hardcoding a service name.
 */
import { parseCellEndpoint } from './cellEndpoints.js'

/**
 * Exit code hello.ts uses when the publication applied but the
 * verification fetch through the ingress failed. scripts/hello-all-in-one.mjs
 * maps this code to a verification-specific hint instead of the generic
 * "is the stack up?" hint. Keep the two in sync: scripts/test/hello-proof.test.mjs
 * pins the pair.
 */
export const HELLO_VERIFY_FAILED_EXIT_CODE = 2

/** Used only when no explicit INGRESS override and no registered endpoint. */
export const DEFAULT_HELLO_INGRESS = 'http://of-host:8080'

/**
 * Pick the ingress base URL for the verification fetch. An explicit INGRESS
 * environment value always wins (existing override behaviour). Otherwise
 * the first endpoint from the cell registry that parses (the plane already
 * canonicalizes entries on write; parse defensively so a malformed entry
 * can never become a URL) becomes `http://<host>:<port>/`. With neither,
 * fall back to the historical default so deploys without a registered
 * endpoint keep validating the same way they always have.
 */
export function resolveHelloIngress(envIngress: string | undefined, endpoints: unknown): string {
  if (envIngress) return envIngress
  if (Array.isArray(endpoints)) {
    for (const entry of endpoints) {
      const parsed = parseCellEndpoint(entry)
      if (!parsed) continue
      const host = parsed.host.includes(':') ? `[${parsed.host}]` : parsed.host
      return `http://${host}:${parsed.port}/`
    }
  }
  return DEFAULT_HELLO_INGRESS
}
