/** Test double for the runtime's redirect-following behavior. When the caller
 *  asks for `redirect: 'follow'`, the runtime — not the updater — would issue
 *  the redirect-target requests. The double records those as simulated calls
 *  and then returns the final body, so a test that expects validated manual
 *  redirects fails if production code delegates following to the runtime. */
export function redirectThenSuccessFetch({ location, finalBody, hops = 1 }) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const mode = init.redirect ?? 'follow'
    calls.push({ url: String(url), redirect: mode })
    if (mode === 'follow') {
      let target = String(url)
      for (let hop = 0; hop < hops; hop++) {
        target = new URL(location, target).toString()
        calls.push({ url: target, redirect: mode, simulated: true })
      }
      const body = typeof finalBody === 'function' ? finalBody(String(url)) : finalBody
      return new Response(body)
    }
    return new Response(null, { status: 302, headers: { location } })
  }
  return { fetchImpl, calls }
}
