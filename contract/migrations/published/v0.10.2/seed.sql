-- Representative pre-upgrade data for the migration replay contract.
insert into plane_cells (cell_id, cluster_id) values ('mig-cell', 'mig-cell');
insert into plane_teams (team_id, name) values ('mig-team', 'Migration Replay Team');
insert into plane_workers (id, team_id, cluster_id, name)
values ('mig-team:mig-worker', 'mig-team', 'mig-cell', 'mig-worker');
insert into plane_vars (worker_id, key, value)
values ('mig-team:mig-worker', 'MIGRATION_MARKER', 'survives-v0.10.2');
insert into plane_kv_namespaces (namespace_id, physical_id, team_id, cluster_id, title)
values ('mig-kv', 'mig-kv-physical', 'mig-team', 'mig-cell', 'migration-kv');
insert into plane_secrets (worker_id, key, value)
values ('mig-team:mig-worker', 'MIGRATION_SECRET', 'enc:v1:migration-ciphertext');
insert into plane_d1_databases (database_id, team_id, cluster_id, name)
values ('mig-d1', 'mig-team', 'mig-cell', 'migration-d1');
insert into plane_r2_buckets (bucket_name, bucket_id, team_id, cluster_id)
values ('migration-r2', 'mig-r2', 'mig-team', 'mig-cell');
insert into plane_queues (queue_id, team_id, cluster_id, name, delivery_delay_seconds)
values ('mig-queue', 'mig-team', 'mig-cell', 'migration-queue', 7);

-- A populated pre-upgrade standalone container deployment. The HEAD schema
-- migration must backfill its build/source metadata without changing the
-- immutable spec that was already serving.
insert into plane_projects (project_id, team_id, name)
values ('mig-project', 'mig-team', 'migration-project');
insert into plane_project_environments (environment_id, project_id, name)
values ('mig-environment', 'mig-project', 'production');
insert into plane_containers (container_id, team_id, cluster_id, environment_id, name)
values ('mig-container', 'mig-team', 'mig-cell', 'mig-environment', 'migration-container');
insert into plane_container_deployments (deployment_id, container_id, spec, cause, created_by)
values (
  'mig-deployment',
  'mig-container',
  '{"image":"registry.example.test/acme/migration@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","imageRef":"registry.example.test/acme/migration:1","env":[],"ports":[{"name":"http","containerPort":8080,"protocol":"http"}],"instance":{"vcpuMicros":250000,"memoryMib":1024,"diskMb":4000},"replicas":1,"volumes":[],"restartPolicy":"always"}',
  'CREATE',
  'migration-seed'
);
update plane_containers set active_deployment_id='mig-deployment' where container_id='mig-container';
