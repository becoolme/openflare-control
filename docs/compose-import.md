# Compose import

Compose import brings an existing `docker-compose.yml` into the platform as a
set of standalone containers (Apps). The plane compiles the file; it never
executes compose on a cell. Each service becomes the same strict
`CreateContainerInput` a user would submit from the app wizard, and the cell
receives the normal signed desired state.

## Flow

1. `POST /api/v1/cells/{cellId}/teams/{teamId}/compose/import` folds the file
   and returns `{ revision, compose, services, skippedServices, issues,
canDeploy }`. It does not write state.
2. The console shows every service, its normalized ports/volumes/env, the
   issues, and a field-level diff against containers already deployed in the
   target project/environment.
3. `POST /api/v1/cells/{cellId}/teams/{teamId}/compose/deploy` resends the
   exact file, the revision and `confirm: true`. The plane recomputes the HMAC
   revision and refuses a mismatch (`OF_COMPOSE_REVISION_MISMATCH`), so a file
   edited between review and confirm is never applied silently.
4. Services are created in dependency order. Container or worker names
   already present in the team on that cell block the import; compose import
   never updates or replaces an existing app. Each service commits as its own
   app deployment, so if a later service fails the plane deletes the services
   this request created, newest first, with the normal delete semantics
   (tombstone, publication and volume purge), then returns the original error.
   The same file can be retried once the cause is fixed. If that compensation
   itself fails, the request answers `500 OF_COMPOSE_DEPLOY_PARTIAL` naming
   the services left behind.

## Crash recovery and retry

Before the first service is created, the plane commits a durable deploy intent
keyed by the cell, team and reviewed revision. Each created container records
that intent id. If the plane restarts or the client disconnects in the middle
of the loop:

- Re-importing the same revision marks the containers owned by that intent as
  `resume` instead of `conflict`; deploying adopts them and creates only the
  services that are still missing. A same-name container from any other
  deployment still reports `OF_COMPOSE_NAME_CONFLICT`.
- The startup and periodic job sweeper marks an orphaned `deploying` intent
  `interrupted` in the audit log. A retry may still resume it during a
  15-minute grace period.
- After the grace period, an abandoned intent's tagged containers are deleted
  in reverse dependency order with the normal delete semantics, and the
  intent becomes `rolled_back`. A failed rollback stays visible with its
  remaining container names in the intent error and a failed audit outcome.

An advisory lock serializes all retries of one revision across plane
replicas. The recovery sweeper only acts when it can take that same lock, so a
live deploy is never mistaken for a crashed one.

The revision is an HMAC-SHA256 over the exact authored text, keyed from the
plane secrets root with the `compose-import-v1` domain. The compose text is
not stored by the import endpoints.

## Normalization

All other code consumes only the folded form. Long and short syntax are
equivalent for every supported field.

| Field                       | Short forms                                        | Long forms                                                    | Notes                                                                                                  |
| --------------------------- | -------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `ports`                     | `"8080"`, `"18080:8080"`, `"127.0.0.1:18080:8080"` | `{ target, published, host_ip, protocol, mode }`              | One port per entry; ranges are rejected. Only `tcp` is supported.                                      |
| `expose`                    | `"3000"`, `"3000/tcp"`                             | —                                                             | Becomes an internal TCP port.                                                                          |
| `volumes`                   | `"data:/var/lib/app"`, `"/path:/data"`             | `{ type, source, target, read_only }`                         | Named and anonymous volumes become managed volumes. Bind mounts are limited to the allowed root below. |
| `environment`               | `["KEY=value"]`                                    | `{ KEY: value }`                                              | `KEY` without `=` reads the host environment and is rejected.                                          |
| `depends_on`                | `["db"]`                                           | `{ db: { condition } }`                                       | `service_started`, `service_healthy` and `service_completed_successfully` are accepted.                |
| `healthcheck`               | —                                                  | `{ test, interval, timeout, retries, start_period, disable }` | `CMD`, `CMD-SHELL`, `NONE` and string tests are normalized.                                            |
| `command`, `entrypoint`     | shell string                                       | argv list                                                     | Shell-form strings are split into an argv list with a warning.                                         |
| `restart`                   | `always`, `unless-stopped`, `on-failure[:N]`, `no` | —                                                             | Maps to `always` or `onFailure`; see the warnings below.                                               |
| `read_only`                 | —                                                  | boolean                                                       | Maps to the container read-only root filesystem.                                                       |
| `deploy.replicas` / `scale` | —                                                  | integer                                                       | 1–8. A service with volumes must use 1.                                                                |

Named compose volumes map to managed volumes with a default size of 1 GB;
resize them from the app's volume page. Compose volume drivers, external
volume identities and host paths are not preserved.

Compose `ports` become raw TCP ports. Add an HTTP domain from an app's page to
serve HTTP. This is deliberate: compose does not distinguish HTTP from any
other TCP protocol.

## Safety restrictions

These produce **blocking** issues and are never silently dropped:

| Key                                                                              | Rule                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `network_mode`, `pid`                                                            | `host` is rejected. Only `none` or `service:<sibling>` is accepted; namespace sharing is approximated by the shared environment network.                                                             |
| `ipc`                                                                            | `host` is rejected.                                                                                                                                                                                  |
| `userns_mode`                                                                    | `host` is rejected.                                                                                                                                                                                  |
| `privileged`                                                                     | `true` is rejected.                                                                                                                                                                                  |
| `cap_add`                                                                        | Only capabilities Docker grants by default are accepted; they are already present, so additional capabilities are rejected.                                                                          |
| `cap_drop`                                                                       | Rejected: the platform uses a fixed capability set.                                                                                                                                                  |
| `devices`                                                                        | Non-empty device lists are rejected.                                                                                                                                                                 |
| `volumes` (bind)                                                                 | Host binds are accepted only below `/srv/openflare/compose`. They become empty managed volumes; existing host files are not copied. All other host paths, including the Docker socket, are rejected. |
| `build`                                                                          | Rejected. Import a prebuilt image instead.                                                                                                                                                           |
| `env_file`                                                                       | Rejected: the plane cannot read files from the compose host.                                                                                                                                         |
| `secrets`, `configs`                                                             | Rejected: they come from host files.                                                                                                                                                                 |
| `extends`, `include`                                                             | Rejected: inline the services in one file.                                                                                                                                                           |
| `volumes_from`, `links`, `external_links`                                        | Rejected. Use named volumes and the environment network.                                                                                                                                             |
| `security_opt`, `sysctls`, `ulimits`, `user`, `working_dir`, `tmpfs`, `shm_size` | Rejected: the strict container spec cannot express them.                                                                                                                                             |
| `deploy` beyond `replicas`/restart condition                                     | Rejected: placement, resources, update and rollback configuration are managed by the platform.                                                                                                       |

Unsupported feature values are redacted. Build contexts, build arguments,
env-file paths, secret names and host bind paths never appear in issues or in
the import response.

## Warnings (accepted with different semantics)

- `unless-stopped` and `no` restart policies are approximated by `always`.
- `on-failure` retry limits are not represented.
- Command health checks become a TCP probe on the first port.
- Published host ports and host IPs are not honoured; the platform allocates
  them, and public TCP exposure is a separate, CIDR-allowlisted operation.
- Named volumes start at 1 GB and lose compose driver/external identity.
- Services with a non-empty `profiles` list are skipped, matching the default
  `docker compose up` behaviour.
- `container_name`, `hostname`, `labels`, `logging`, and resource hints such as
  `mem_limit`/`cpus` are ignored; use the app instance size instead.

## Not yet supported

- Updating an existing app from compose (import is create-only; adopting the same revision's own interrupted stack is the one exception).
- Building images from a compose `build:` section.
- Compose profiles selected at deploy time.
- Multiple compose files, `extends`, and `include`.
- Compose secrets/configs materialized from host files.

These return blocking issues rather than partial, surprising deployments.
