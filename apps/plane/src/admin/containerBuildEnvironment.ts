/**
 * Per-app sealed build environment for image builds (image build pipeline §6).
 *
 * The variables/secrets live on the container row, sealed with the same
 * `SecretsCipher` shape the Worker git build environment uses
 * (`gitBuildEnvironment.ts`). Reads return names only for secret entries
 * (non-secret values are returned, as on the Worker surface); writes are
 * revision-checked with `If-Match`, and an omitted secret value keeps the
 * stored one while an omitted entry deletes it. A build-secret value is
 * decrypted only into a runner claim response — never into the job row,
 * stage logs or an audit event — so every audit detail here carries names
 * only.
 */
import { randomUUID } from 'node:crypto'
import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import type { PoolClient } from 'pg'
import { type Row, type AdminDeps, parse, readJson, rows, s } from './context.js'
import {
  buildEnvironmentDraft,
  buildVariableName,
  readBuildEnvironment,
  resolveBuildEnvironment,
  sealBuildEnvironment,
  type BuildVariable,
} from '../gitBuildEnvironment.js'
import { secretContexts } from '../secretContexts.js'
import { writeAudit } from './standaloneContainers.js'

const base = '/api/v1/cells/:cellId/teams/:teamId/containers/:name/build-environment'

/** Write body: the same variable draft the Worker git surface accepts,
 * wrapped in an object like the app preview-settings `environment` field so
 * the typed operation carries named fields. */
export const containerBuildEnvironmentInput = z
  .object({ variables: buildEnvironmentDraft })
  .strict()

function publicVariables(items: BuildVariable[]) {
  return items.map((item) => (item.secret ? { name: item.name, secret: true } : item))
}

function revisionOf(row: Row): string {
  return row.build_env_revision == null ? s(row.container_id) : s(row.build_env_revision)
}

async function loadBuildEnvironmentRow(
  db: AdminDeps | PoolClient,
  team: string,
  cell: string,
  name: string,
  lock: boolean
): Promise<Row> {
  const [row] = await rows(
    db,
    `select container_id, build_environment, build_env_revision
       from plane_containers
      where team_id=$1 and cluster_id=$2 and name=$3 and deleted_at is null
      ${lock ? 'for update' : ''}`,
    [team, cell, name]
  )
  if (!row) throw new OfControlError(404, 'Container not found', 'OF_CONTAINER_NOT_FOUND')
  return row
}

function assertRevision(header: string | undefined, revision: string): void {
  if (header !== '"' + revision + '"') {
    throw new OfControlError(412, 'Build environment changed. Reload before saving.')
  }
}

export function registerContainerBuildEnvironment(app: Hono, deps: AdminDeps): void {
  app.get(base, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const row = await loadBuildEnvironmentRow(deps, team, cell, name, false)
    const revision = revisionOf(row)
    const items = readBuildEnvironment(
      deps.secrets,
      row.build_environment == null ? null : s(row.build_environment),
      secretContexts.containerBuildEnvironment(s(row.container_id))
    )
    c.header('ETag', '"' + revision + '"')
    c.header('Cache-Control', 'no-store')
    return c.json({ data: { revision, variables: publicVariables(items) } })
  })

  app.put(base, async (c) => {
    const draft = parse(containerBuildEnvironmentInput, await readJson(c, 128 * 1024)).variables
    const { cellId: cell, teamId: team, name } = c.req.param()
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      const row = await loadBuildEnvironmentRow(client, team, cell, name, true)
      const revision = revisionOf(row)
      assertRevision(c.req.header('if-match'), revision)
      const previous = readBuildEnvironment(
        deps.secrets,
        row.build_environment == null ? null : s(row.build_environment),
        secretContexts.containerBuildEnvironment(s(row.container_id))
      )
      const items = resolveBuildEnvironment(draft, previous)
      const nextRevision = randomUUID()
      await client.query(
        'update plane_containers set build_environment=$2,build_env_revision=$3,updated_at=now() where container_id=$1',
        [
          row.container_id,
          sealBuildEnvironment(
            deps.secrets,
            items,
            secretContexts.containerBuildEnvironment(s(row.container_id))
          ),
          nextRevision,
        ]
      )
      await writeAudit(client, c, {
        teamId: team,
        action: 'container.build_environment.set',
        targetKind: 'container',
        targetId: s(row.container_id),
        detail: {
          containerName: name,
          variableNames: items.map((item) => item.name),
          secretNames: items.filter((item) => item.secret).map((item) => item.name),
        },
      })
      await client.query('commit')
      c.header('ETag', '"' + nextRevision + '"')
      c.header('Cache-Control', 'no-store')
      return c.json({ data: { revision: nextRevision, variables: publicVariables(items) } })
    } catch (error) {
      await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
  })

  app.delete(`${base}/:variableName`, async (c) => {
    const variableName = parse(buildVariableName, c.req.param('variableName'))
    const { cellId: cell, teamId: team, name } = c.req.param()
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      const row = await loadBuildEnvironmentRow(client, team, cell, name, true)
      const revision = revisionOf(row)
      assertRevision(c.req.header('if-match'), revision)
      const previous = readBuildEnvironment(
        deps.secrets,
        row.build_environment == null ? null : s(row.build_environment),
        secretContexts.containerBuildEnvironment(s(row.container_id))
      )
      const removed = previous.find((item) => item.name === variableName)
      if (!removed) {
        throw new OfControlError(404, 'Build variable not found', 'OF_BUILD_VARIABLE_NOT_FOUND')
      }
      const items = previous.filter((item) => item.name !== variableName)
      const nextRevision = randomUUID()
      await client.query(
        'update plane_containers set build_environment=$2,build_env_revision=$3,updated_at=now() where container_id=$1',
        [
          row.container_id,
          sealBuildEnvironment(
            deps.secrets,
            items,
            secretContexts.containerBuildEnvironment(s(row.container_id))
          ),
          nextRevision,
        ]
      )
      await writeAudit(client, c, {
        teamId: team,
        action: 'container.build_environment.delete',
        targetKind: 'container',
        targetId: s(row.container_id),
        detail: { containerName: name, variableName, secret: removed.secret },
      })
      await client.query('commit')
      c.header('ETag', '"' + nextRevision + '"')
      c.header('Cache-Control', 'no-store')
      return c.json({
        data: {
          revision: nextRevision,
          variables: publicVariables(items),
          name: variableName,
          deleted: true,
        },
      })
    } catch (error) {
      await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
  })
}
