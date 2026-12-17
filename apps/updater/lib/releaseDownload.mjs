/** Shared redirect policy for updater release downloads. The advisory-feed
 *  helper owns the per-hop mechanics; this module adds the two release-plane
 *  rules that differ by source:
 *
 *  - loopback HTTP remains available only for the initial URL because local
 *    drills explicitly use it; redirects are always strict HTTPS;
 *  - canonical GitHub release URLs may cross only to GitHub's release-asset
 *    CDN hosts, so a compromised or malformed redirect cannot turn the
 *    privileged updater into an arbitrary HTTPS client. Operator-configured
 *    mirror URLs are not constrained to a hardcoded host set. */
import { fetchWithValidatedHttpsRedirects } from 'openflare-advisory-feed'

const GITHUB_RELEASE_REDIRECT_HOSTS = Object.freeze([
  'github.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
])

export function fetchReleaseDownloadWithValidatedRedirects(
  fetchImpl,
  url,
  init = {},
  { label = 'release download' } = {}
) {
  let allowedHosts
  try {
    if (new URL(url).hostname === 'github.com') allowedHosts = GITHUB_RELEASE_REDIRECT_HOSTS
  } catch {
    // The shared helper produces the canonical invalid-URL error below.
  }
  return fetchWithValidatedHttpsRedirects(fetchImpl, url, init, {
    label,
    allowLoopbackHttp: true,
    allowedHosts,
  })
}
