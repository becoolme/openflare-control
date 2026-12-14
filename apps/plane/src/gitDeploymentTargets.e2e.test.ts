import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { applySchema } from './applySchema.js'
import { mapGitRepositoryBinding, processGitWebhook } from './gitDeployments.js'

const databaseUrl = process.env.DATABASE_URL
const maybe = databaseUrl ? describe : describe.skip
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

function connectionFor(database: string) {
  const url = new URL(databaseUrl ?? 'postgresql://skipped/')
  url.pathname = `/${database}`
  return url.toString()
}

function databaseName() {
  return `ofgitTarget${randomBytes(6).toString('hex')}`.toLowerCase()
}

function gitBindingId(suffix: string) {
  return `gb${suffix.padStart(24, '0')}`.slice(0, 26)
}

maybe('git repository binding target generalization', () => {
  const admin = new Pool({ connectionString: connectionFor('postgres') })

  afterAll(async () => {
    await admin.end()
  })

  it('migrates worker bindings, enforces exactly one target, and enqueues app source jobs', async () => {
    const database = databaseName()
    await admin.query(`create database ${database}`)
    const pool = new Pool({ connectionString: connectionFor(database) })
    try {
      const oldSchema = readFileSync(
        path.join(root, 'contract/migrations/published/v0.10.2/schema.sql'),
        'utf8'
      )
      await pool.query(oldSchema)

      const installationId = '424242'
      const workerBindingId = gitBindingId('1')
      await pool.query(
        `insert into plane_cells (cell_id, cluster_id) values ('target-cell','target-cell')`
      )
      await pool.query(
        `insert into plane_teams (team_id, name) values ('target-team','Target Team')`
      )
      await pool.query(
        `insert into plane_workers (id, team_id, cluster_id, name)
           values ('target-team:worker','target-team','target-cell','worker')`
      )
      await pool.query(
        `insert into plane_github_installations
           (installation_id, app_id, account_login, account_type, private_key_secret_ref, webhook_secret_ref)
           values ($1,'123456','openflare-test','Organization','env-file:GITHUB_APP_PRIVATE_KEY_FILE','env-file:GITHUB_WEBHOOK_SECRET_FILE')`,
        [installationId]
      )
      await pool.query(
        `insert into plane_git_repositories
           (binding_id, installation_id, team_id, cell_id, worker_id, worker_name, repo_owner, repo_name, branch)
           values ($1,$2,'target-team','target-cell','target-team:worker','worker','OpenFlare-Test','worker-repo','main')`,
        [workerBindingId, installationId]
      )

      await applySchema(pool)

      const migrated = await pool.query(
        `select target_type, worker_id, worker_name, container_id, container_name
           from plane_git_repositories where binding_id=$1`,
        [workerBindingId]
      )
      expect(migrated.rows[0]).toEqual({
        target_type: 'worker',
        worker_id: 'target-team:worker',
        worker_name: 'worker',
        container_id: null,
        container_name: null,
      })
      const nullability = await pool.query(
        `select column_name, is_nullable
           from information_schema.columns
          where table_name='plane_git_repositories'
            and column_name in ('worker_id','worker_name','container_id','container_name')`
      )
      expect(
        Object.fromEntries(nullability.rows.map((row) => [row.column_name, row.is_nullable]))
      ).toEqual({
        worker_id: 'YES',
        worker_name: 'YES',
        container_id: 'YES',
        container_name: 'YES',
      })

      await pool.query(
        `insert into plane_projects (project_id, team_id, name)
           values ('prj_target','target-team','applications')`
      )
      await pool.query(
        `insert into plane_project_environments (environment_id, project_id, name)
           values ('env_target','prj_target','production')`
      )
      await pool.query(
        `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name)
           values ('ctr_target','target-team','target-cell','env_target','web')`
      )
      await pool.query(
        `insert into plane_workers (id, team_id, cluster_id, name)
           values ('target-team:other','target-team','target-cell','other')`
      )

      const insertBinding = (shape: {
        bindingId: string
        targetType: string
        workerId?: string | null
        workerName?: string | null
        containerId?: string | null
        containerName?: string | null
        repoName: string
      }) =>
        pool.query(
          `insert into plane_git_repositories
             (binding_id, installation_id, team_id, cell_id, target_type,
              worker_id, worker_name, container_id, container_name,
              repo_owner, repo_name, branch)
           values ($1,$2,'target-team','target-cell',$3,$4,$5,$6,$7,'OpenFlare-Test',$8,'main')`,
          [
            shape.bindingId,
            installationId,
            shape.targetType,
            shape.workerId ?? null,
            shape.workerName ?? null,
            shape.containerId ?? null,
            shape.containerName ?? null,
            shape.repoName,
          ]
        )

      await expect(
        insertBinding({
          bindingId: gitBindingId('2'),
          targetType: 'worker',
          workerId: 'target-team:other',
          workerName: 'other',
          containerId: 'ctr_target',
          containerName: 'web',
          repoName: 'both-targets',
        })
      ).rejects.toMatchObject({ code: '23514' })
      await expect(
        insertBinding({
          bindingId: gitBindingId('3'),
          targetType: 'worker',
          repoName: 'neither-target',
        })
      ).rejects.toMatchObject({ code: '23514' })
      await expect(
        insertBinding({
          bindingId: gitBindingId('4'),
          targetType: 'app',
          containerId: 'ctr_target',
          containerName: 'web',
          repoName: 'app-repo',
        })
      ).resolves.toMatchObject({ rowCount: 1 })
      await expect(
        insertBinding({
          bindingId: gitBindingId('5'),
          targetType: 'app',
          containerId: 'ctr_target',
          containerName: 'web',
          repoName: 'second-app-repo',
        })
      ).rejects.toMatchObject({ code: '23505' })

      // App-only build settings cannot be attached to a Worker binding.
      await expect(
        pool.query(
          `update plane_git_repositories set dockerfile_path='Dockerfile' where binding_id=$1`,
          [workerBindingId]
        )
      ).rejects.toMatchObject({ code: '23514' })

      await pool.query(
        `update plane_git_repositories
            set strategy_preference='dockerfile', dockerfile_path='Dockerfile',
                build_args='{"NODE_ENV":"production"}'::jsonb, build_overrides='{}'::jsonb
          where binding_id=$1`,
        [gitBindingId('4')]
      )
      const appRow = await pool.query('select * from plane_git_repositories where binding_id=$1', [
        gitBindingId('4'),
      ])
      expect(mapGitRepositoryBinding(appRow.rows[0])).toMatchObject({
        targetType: 'app',
        target: { type: 'app', id: 'ctr_target', name: 'web' },
        workerId: null,
        workerName: null,
        containerId: 'ctr_target',
        containerName: 'web',
      })

      const workerPush = await processGitWebhook(pool, {
        provider: 'github',
        deliveryId: 'delivery-worker-target-migration',
        eventType: 'push',
        installationId,
        connectionId: null,
        repositoryOwner: 'openflare-test',
        repositoryName: 'worker-repo',
        ref: 'refs/heads/main',
        branch: 'main',
        commitSha: 'a'.repeat(40),
      })
      expect(workerPush).toMatchObject({
        outcome: 'ENQUEUED',
        bindingId: workerBindingId,
      })
      const workerJob = await pool.query(
        'select worker_id, worker_name, status from plane_git_deployments where binding_id=$1',
        [workerBindingId]
      )
      expect(workerJob.rows[0]).toMatchObject({
        worker_id: 'target-team:worker',
        worker_name: 'worker',
        status: 'QUEUED',
      })

      const appPush = await processGitWebhook(pool, {
        provider: 'github',
        deliveryId: 'delivery-app-target-not-enqueued',
        eventType: 'push',
        installationId,
        connectionId: null,
        repositoryOwner: 'openflare-test',
        repositoryName: 'app-repo',
        ref: 'refs/heads/main',
        branch: 'main',
        commitSha: 'b'.repeat(40),
        commitMessage: 'feat: deploy app',
        commitAuthorLogin: 'octocat',
      })
      expect(appPush.outcome).toBe('ENQUEUED')
      const appJobs = await pool.query(
        `select target_type, worker_id, worker_name, container_id, container_name,
                status, commit_message, commit_author_login, strategy_preference,
                dockerfile_path, build_args, build_overrides
           from plane_git_deployments where binding_id=$1`,
        [gitBindingId('4')]
      )
      expect(appJobs.rows).toHaveLength(1)
      expect(appJobs.rows[0]).toMatchObject({
        target_type: 'app',
        worker_id: null,
        worker_name: null,
        container_id: 'ctr_target',
        container_name: 'web',
        status: 'QUEUED',
        commit_message: 'feat: deploy app',
        commit_author_login: 'octocat',
        strategy_preference: 'dockerfile',
        dockerfile_path: 'Dockerfile',
        build_args: { NODE_ENV: 'production' },
        build_overrides: {},
      })
    } finally {
      await pool.end().catch(() => {})
      for (let attempt = 0; attempt < 10; attempt++) {
        try {
          await admin.query(`drop database if exists ${database}`)
          break
        } catch {
          // ignore: the dropped pool may still hold a connection for a moment; retry the drop
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
      }
    }
  }, 60_000)
})
