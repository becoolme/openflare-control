/** Own only teams created successfully by this run. Never adopt a pre-existing team. */
export function teamFixtures({ plane, token, cell, fetchImpl = fetch }) {
  const owned = new Set()
  async function request(method, route) {
    const response = await fetchImpl(`${plane}${route}`, {
      method,
      signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${token}` },
    })
    if (!response.ok && response.status !== 404)
      throw new Error(`fixture cleanup ${method} ${route}: ${response.status}`)
    return response.status === 404 || response.status === 204 ? null : response.json()
  }
  return {
    created(team) {
      owned.add(team)
    },
    async cleanup() {
      const results = []
      for (const team of owned) {
        try {
          const base = `/api/v1/cells/${encodeURIComponent(cell)}`
          const listed = await request('GET', `${base}/workers?teamId=${encodeURIComponent(team)}`)
          const workers = listed?.data?.workers
          if (!Array.isArray(workers)) throw new Error('fixture worker inventory missing')
          for (const worker of workers) {
            if (worker.teamId !== team || worker.clusterId !== cell)
              throw new Error('fixture cleanup refused foreign worker')
          }
          for (const worker of workers) {
            if (typeof worker.name !== 'string' || !worker.name)
              throw new Error('fixture worker name missing')
            await request(
              'DELETE',
              `${base}/teams/${encodeURIComponent(team)}/workers/${encodeURIComponent(worker.name)}`
            )
          }
          await request('DELETE', `/api/v1/teams/${encodeURIComponent(team)}`)
          results.push({ team, status: 'passed' })
          owned.delete(team)
        } catch (error) {
          results.push({ team, status: 'failed', error: error.message })
        }
      }
      return results
    },
  }
}
