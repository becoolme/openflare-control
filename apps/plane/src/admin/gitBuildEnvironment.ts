import { randomUUID } from 'node:crypto'
import type { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, parse, readJson } from './context.js'
import {
  buildEnvironmentDraft,
  readBuildEnvironment,
  resolveBuildEnvironment,
  sealBuildEnvironment,
} from '../gitBuildEnvironment.js'
import { secretContexts } from '../secretContexts.js'

export const gitWorkerScope = '/api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy'

export function registerGitBuildEnvironment(app: Hono, deps: AdminDeps) {
  app.on(['GET', 'PUT'], `${gitWorkerScope}/build-environment`, async (c) => {
    const writing = c.req.method === 'PUT'
    const draft = writing ? parse(buildEnvironmentDraft, await readJson(c, 128 * 1024)) : null
    const { cellId, teamId, name } = c.req.param()
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      const row = (
        await client.query(
          'select binding_id,build_environment,build_env_revision from plane_git_repositories where cell_id=$1 and team_id=$2 and worker_name=$3' +
            (writing ? ' for update' : ''),
          [cellId, teamId, name]
        )
      ).rows[0]
      if (!row) throw new OfControlError(404, 'Git repository binding not found')
      let revision = row.build_env_revision ?? row.binding_id
      let items = readBuildEnvironment(
        deps.secrets,
        row.build_environment,
        secretContexts.gitRepositoryBuildEnvironment(String(row.binding_id))
      )
      if (draft) {
        if (c.req.header('if-match') !== '"' + revision + '"')
          throw new OfControlError(412, 'Git build settings changed. Reload before saving.')
        items = resolveBuildEnvironment(draft, items)
        revision = randomUUID()
        await client.query(
          'update plane_git_repositories set build_environment=$2,build_env_revision=$3 where binding_id=$1',
          [
            row.binding_id,
            sealBuildEnvironment(
              deps.secrets,
              items,
              secretContexts.gitRepositoryBuildEnvironment(String(row.binding_id))
            ),
            revision,
          ]
        )
      }
      await client.query('commit')
      c.header('ETag', '"' + revision + '"')
      c.header('Cache-Control', 'no-store')
      return c.json({
        data: {
          revision,
          variables: items.map((i) => (i.secret ? { name: i.name, secret: true } : i)),
        },
      })
    } catch (e) {
      await client.query('rollback').catch(() => {})
      throw e
    } finally {
      client.release()
    }
  })
}
