-- Representative pre-upgrade data for the migration replay contract.
-- Values are deliberately small but exercise ownership, worker identity and
-- one persisted env var across the upgrade.
insert into plane_cells (cell_id, cluster_id) values ('mig-cell', 'mig-cell');
insert into plane_teams (team_id, name) values ('mig-team', 'Migration Replay Team');
insert into plane_workers (id, team_id, cluster_id, name)
values ('mig-team:mig-worker', 'mig-team', 'mig-cell', 'mig-worker');
insert into plane_vars (worker_id, key, value)
values ('mig-team:mig-worker', 'MIGRATION_MARKER', 'survives-v0.9.0');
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
