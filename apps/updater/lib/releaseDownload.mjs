/** Shared redirect policy for updater release downloads. The advisory-feed
 *  helper owns the per-hop mechanics; this module adds the two release-plane
 *  rules that differ by source:
 *
 *  - loopback HTTP remains available only for the initial URL because local
 *    drills explicitly use it; redirects are always strict HTTPS;
 *  - canonical GitHub release URLs may cross only to GitHub's release-asset
 *    CDN hosts, while operator-configured mirror URLs may redirect only
 *    within the exact host the operator selected. Neither source may turn the
 *    privileged updater into an arbitrary HTTPS client. */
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
    const hostname = new URL(url).hostname
    allowedHosts = hostname === 'github.com' ? GITHUB_RELEASE_REDIRECT_HOSTS : [hostname]
  } catch {
    // The shared helper produces the canonical invalid-URL error below.
  }
  return fetchWithValidatedHttpsRedirects(fetchImpl, url, init, {
    label,
    allowLoopbackHttp: true,
    allowedHosts,
  })
}
