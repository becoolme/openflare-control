/**
 * Project-membership move for one live standalone container (issue #2166).
 *
 * The move rewrites the container's environment foreign key inside the same
 * mutation transaction that republishes desired state, so the cell registers
 * the container's network identity in the target environment when it
 * converges — the deployment, volumes, domains, variables and secrets are
 * untouched and the container does not have to stop. The target environment
 * must already exist: project membership changes are deliberate, and a
 * mistyped name must be a 404 instead of silently forking a project.
 *
 * Authorization is inherited from the container route template: API keys
 * need `containers:write`, members follow the container allow-list, and
 * worker tokens never reach this route. See
 * docs/security/authorization-inventory.md.
 */
import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, parse, readJson, rows, s } from './context.js'
import {
  assertEnvironmentNameFree,
  environmentName,
  findEnvironment,
  projectLockKey,
  projectName,
} from './projects.js'
import { mutateStandaloneContainer, viewOf, writeAudit } from './standaloneContainers.js'
import { serviceConsumersOf } from './containerServiceConsumers.js'

/** Move one live container to an existing project environment. The target is
 * strict rather than auto-created: project membership changes are deliberate,
 * and a mistyped name must be a 404 instead of silently forking a project. */
export const moveContainerInput = z
  .object({
    project: projectName,
    environment: environmentName,
  })
  .strict()
export type MoveContainerInput = z.infer<typeof moveContainerInput>

export function registerContainerMove(app: Hono, deps: AdminDeps): void {
  const base = '/api/v1/cells/:cellId/teams/:teamId/containers'

  app.post(`${base}/:name/move`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const body = parse(moveContainerInput, await readJson(c))
    const mutation = await mutateStandaloneContainer(
      deps,
      c,
      'CONTAINER_MOVE',
      async (client, row) => {
        const target = await findEnvironment(client, team, body.project, body.environment)
        if (!target)
          throw new OfControlError(
            404,
            `Environment '${body.project}/${body.environment}' not found`,
            'OF_ENVIRONMENT_NOT_FOUND'
          )
        await assertEnvironmentNameFree(client, target.environmentId, name, {
          kind: 'container',
          id: s(row.container_id),
        })
        const environmentChanges = s(row.environment_id) !== target.environmentId
        if (environmentChanges) {
          const consumers = await serviceConsumersOf(client, team, cell, name)
          if (consumers.length)
            throw new OfControlError(
              409,
              `Container is bound by worker '${consumers[0]}'; remove the service binding before moving it`,
              'OF_CONTAINER_REFERENCED'
            )
        }
        const [membership] = await rows(
          client,
          `select member.stack_id, count(member2.container_id)::int as member_count
             from plane_container_stack_members member
             join plane_container_stack_members member2 on member2.stack_id=member.stack_id
             join plane_containers other on other.container_id=member2.container_id
            where member.container_id=$1 and other.deleted_at is null
            group by member.stack_id`,
          [row.container_id]
        )
        if (environmentChanges && membership && Number(membership.member_count) > 1)
          throw new OfControlError(
            409,
            'Container belongs to a multi-service stack; move or delete the whole stack instead of one member',
            'OF_CONTAINER_REFERENCED'
          )
        await client.query(
          'update plane_containers set environment_id=$2, updated_at=now() where container_id=$1',
          [row.container_id, target.environmentId]
        )
        if (environmentChanges && membership)
          await client.query(
            'update plane_container_stacks set environment_id=$2, updated_at=now() where stack_id=$1',
            [membership.stack_id, target.environmentId]
          )
        await writeAudit(client, c, {
          teamId: team,
          action: 'container.move',
          targetKind: 'container',
          targetId: s(row.container_id),
          detail: {
            name,
            from: {
              project: s(row.project_name),
              environment: s(row.environment_name),
              environmentId: s(row.environment_id),
            },
            to: {
              project: target.projectName,
              environment: target.name,
              environmentId: target.environmentId,
            },
            ...(membership ? { stackId: s(membership.stack_id) } : {}),
          },
        })
      },
      { lockKeys: [projectLockKey(team)] }
    )
    const container = await viewOf(deps, team, cell, name, deps.tlsVerification?.intervalMs)
    return c.json({ data: { container, revision: mutation.revision } })
  })
}
