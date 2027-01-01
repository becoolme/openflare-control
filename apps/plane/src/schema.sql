-- Reference plane schema (Postgres). Single owner; cell id == cluster id.
create table if not exists plane_cells (
  cell_id text primary key,
  cluster_id text not null unique,
  revision bigint not null default 0 check (revision >= 0),
  capabilities jsonb,
  created_at timestamptz not null default now()
);

-- Per-cell pull credentials. The plaintext token is returned exactly once by
-- POST /api/v1/cells/:cellId/token; only the sha256 lives here, so a database
-- read cannot mint a credential and one leaked token cannot reach another
-- cell's data (render-inputs carries every worker secret of its cell).
create table if not exists plane_cell_tokens (
  cell_id text primary key references plane_cells(cell_id) on delete cascade,
  token_hash text not null,
  created_at timestamptz not null default now()
);

-- Lifecycle state for multi-server placement. ACTIVE accepts new workers;
-- DRAINING refuses new placements (the operator is evacuating it) while
-- existing workers keep publishing. Cells spring into existence lazily on
-- first publish, so a missing row behaves as ACTIVE — the status only
-- constrains cells an operator explicitly registered and marked.
alter table plane_cells add column if not exists status text not null default 'ACTIVE';
-- This generation changes only on a placement lifecycle transition. A
-- sequence also fences requests surviving deletion and reuse of a cell id.
create sequence if not exists plane_cell_status_generation;
alter table plane_cells add column if not exists status_generation bigint not null
  default nextval('plane_cell_status_generation');

-- LOST is the explicit operator declaration that the cell is gone for good:
-- it refuses placements and publishes an empty desired document until the
-- operator sets the cell ACTIVE again. Reassert the constraint because
-- installations created before LOST already carry the two-state check.
alter table plane_cells drop constraint if exists plane_cells_status_check;
alter table plane_cells
  add constraint plane_cells_status_check check (status in ('ACTIVE','DRAINING','LOST'));

-- Operator evidence for the explicit loss declaration. The fields clear when
-- the cell is made ACTIVE again; DRAINING leaves them for diagnosis.
alter table plane_cells add column if not exists lost_reason text;
alter table plane_cells add column if not exists lost_declared_by text;
alter table plane_cells add column if not exists lost_declared_at timestamptz;
-- Monotone identity of the cell's loss declarations. Each transition into
-- LOST increments it; failover runs capture it so a later loss of the same
-- cell can never satisfy work admitted for an earlier declaration. Existing
-- rows start at zero; the first declaration after this upgrade becomes one.
alter table plane_cells add column if not exists lost_generation bigint;
update plane_cells set lost_generation=0 where lost_generation is null;
alter table plane_cells alter column lost_generation set default 0;
alter table plane_cells alter column lost_generation set not null;

-- Last successful authenticated desired-state poll by the cell controller,
-- whether it received the signed envelope (200) or a not-modified response
-- (304). Null until the first poll. The write is throttled so frequent polls
-- update the row at most once per short interval.
alter table plane_cells add column if not exists last_poll_at timestamptz;

-- Edge-registry of where a cell's of-host ingress is reachable
-- ("host:port" entries, overlay or private-network addresses). The plane
-- never dials these itself — the sync model is strictly cell-pull — so this
-- table exists purely to serve the edge route-index. Write access is the
-- admin API; read access is the scoped edge token below.
create table if not exists plane_cell_endpoints (
  cell_id text primary key references plane_cells(cell_id) on delete cascade,
  endpoints jsonb not null,
  updated_at timestamptz not null default now()
);

-- Scoped edge-router credentials for GET /api/internal/edge/route-index.
-- Hash-only storage for the same reason as plane_cell_tokens. Unlike cell
-- tokens, several may coexist deliberately: rotation overlaps by minting the
-- successor, deploying it to the router fleet, then revoking the predecessor
-- by its hash. The route index is edge-global, so the tokens carry no cell
-- scope — but they read no secrets either (hostnames and endpoints only).
-- Backup job queue. The backup-runner polls this (pull model, same as
-- cells and the git-runner): the plane never dials the runner. Rows are the
-- backup history; retention pruning removes row and artifact together, so
-- history is exactly the set of extant restore points plus any failures not
-- yet pruned. artifact_file is a bare filename inside the shared backup
-- directory — never a path — so download validation is a shape check.
-- Dynamic offsite upload targets for backup artifacts. Multiple rows mean
-- multiple concurrent copies; the secret key is encrypted at rest with the
-- plane secrets cipher and only ever leaves the plane through the scoped
-- internal backup channel. Operators manage rows through the admin API —
-- no env vars, no service restarts.
-- Operator API keys for the management surface. Unlike the master admin
-- token these are plural, labeled, expirable and scoped; the plaintext is
-- returned exactly once at creation and only the sha256 lives here. Key
-- management itself is master-token-only: no key may mint or mutate keys,
-- so a leaked scoped key can never escalate itself.
create table if not exists plane_api_keys (
  id text primary key,
  label text not null,
  token_hash text not null unique,
  scopes jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz
);

-- Stable control-plane installation identity (#2346). Exactly one row exists
-- for the lifetime of the database — a restored backup keeps its id, a fresh
-- install generates one here. Extensions receive it at registration so they
-- can namespace installation-local state without calling an owner-only
-- endpoint.
create table if not exists plane_installation (
  id text primary key check (id ~ '^inst_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  created_at timestamptz not null default now()
);
-- The constant-expression unique index enforces the singleton without a
-- discriminator column in the wire-visible table shape.
create unique index if not exists plane_installation_singleton
  on plane_installation ((true));
-- The advisory lock serializes concurrent first boots: a bare
-- `where not exists` insert can produce two different ids when two plane
-- instances race against a fresh database (the generated ids never conflict,
-- so neither insert fails). Each plpgsql query takes a fresh READ COMMITTED
-- snapshot, so the loser sees the winner's row once it can run.
do $$
begin
  perform pg_advisory_xact_lock(hashtext('plane_installation_bootstrap'));
  if not exists (select 1 from plane_installation) then
    insert into plane_installation (id) values ('inst_' || gen_random_uuid()::text);
  end if;
end
$$;

-- Out-of-process plane extensions and their registration health. The
-- manifest is declarative metadata owned by the extension; the plane does not
-- execute it. Health is the latest reported state, derived to `offline` in
-- reads once heartbeats stop.
create table if not exists plane_extensions (
  id text primary key check (id ~ '^[a-z0-9][a-z0-9-]*$'),
  display_name text not null,
  version text not null,
  extension_api_version integer not null,
  identity_key_id text,
  manifest jsonb not null check (jsonb_typeof(manifest) = 'object'),
  status text not null default 'offline' check (status in ('healthy','degraded','unhealthy','offline')),
  status_reason text,
  registered_at timestamptz not null default now(),
  last_seen_at timestamptz,
  last_heartbeat_at timestamptz
);
alter table plane_extensions add column if not exists identity_key_id text;
alter table plane_extensions add column if not exists last_heartbeat_at timestamptz;
-- Console user whose session minted the key (`POST /api/v1/api-keys` or an
-- approved `of login`); null when the master token minted it directly.
-- Disabling that user revokes its keys.
alter table plane_api_keys add column if not exists created_by text;
create index if not exists plane_api_keys_created_by
  on plane_api_keys(created_by) where created_by is not null and revoked_at is null;
-- Credentials minted for one extension. There is deliberately no foreign key:
-- deregistration revokes every credential but keeps the revoked rows as key
-- history after the extension row itself is removed.
alter table plane_api_keys add column if not exists extension_id text;
create index if not exists plane_api_keys_extension
  on plane_api_keys(extension_id) where extension_id is not null;

-- One-time codes for browser login of the `of` CLI (loopback + PKCE). Only
-- the code hash is stored; rows are short-lived and pruned on approve.
create table if not exists plane_cli_auth_codes (
  code_hash text primary key,
  challenge text not null,
  label text not null,
  expires_at timestamptz not null,
  used_at timestamptz
);
-- Expired-row pruning (admin/cliAuth.ts) scans by expiry.
create index if not exists plane_cli_auth_codes_expiry
  on plane_cli_auth_codes(expires_at);
-- Approver identity for revocation-aware exchange: a code approved through
-- an admin console session dies with that session; one approved directly
-- with the master token dies when the master credential family (admin
-- token or console password) rotates. Rows approved before these columns
-- existed carry nulls and fail closed at exchange.
alter table plane_cli_auth_codes add column if not exists approver_session_hash text;
alter table plane_cli_auth_codes add column if not exists approver_fingerprint text;
-- Concurrency-safe single approval: two requests for the same PKCE challenge
-- must not both insert a code under READ COMMITTED. Older deployments relied
-- on a `where not exists` guard, which a concurrent uncommitted row defeats,
-- so deduplicate any rows it already produced before enforcing the constraint.
-- Keep the newest-expiring row per challenge, breaking ties by code hash so
-- repeated boots pick the same survivor.
delete from plane_cli_auth_codes older
  using plane_cli_auth_codes newer
 where older.challenge = newer.challenge
   and (older.expires_at, older.code_hash) < (newer.expires_at, newer.code_hash);
create unique index if not exists plane_cli_auth_codes_challenge on plane_cli_auth_codes(challenge);
-- Pending login requests a CLI registers before it opens the browser. Approval
-- names one of these rows by id, so the values the approval page shows (the
-- loopback port and the key label) come from server state instead of the
-- approval URL. Unused rows are short-lived and pruned on registration;
-- approved rows are kept for the "already used" answer.
create table if not exists plane_cli_auth_requests (
  id text primary key,
  challenge text not null,
  port integer not null,
  label text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz
);
-- One challenge belongs to one pending request: a duplicate registration is
-- refused rather than allowed to shadow the first row.
create unique index if not exists plane_cli_auth_requests_challenge
  on plane_cli_auth_requests(challenge);
create index if not exists plane_cli_auth_requests_expiry
  on plane_cli_auth_requests(expires_at);
-- Which registration a code was approved from. Codes approved through the
-- deprecated URL-only endpoint carry null.
alter table plane_cli_auth_codes add column if not exists request_id text;

create table if not exists plane_backup_destinations (
  id text primary key,
  name text not null,
  type text not null default 's3',
  endpoint text not null,
  bucket text not null,
  access_key text not null,
  secret_key text not null,
  region text not null default 'auto',
  prefix text not null default 'openflare-backups',
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists plane_backup_jobs (
  id text primary key,
  kind text not null,
  status text not null,
  requested_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  artifact_file text,
  artifact_bytes bigint,
  artifact_sha256 text,
  uploads jsonb not null default '[]'::jsonb,
  error text
);
alter table plane_backup_jobs add column if not exists uploads jsonb not null default '[]'::jsonb;
-- B5: backup jobs carry a runner lease so a crashed runner's job is failed
-- by the job sweeper instead of staying 'running' (and blocking enqueue).
alter table plane_backup_jobs add column if not exists lease_expires_at timestamptz;
alter table plane_backup_jobs add column if not exists heartbeat_at timestamptz;
-- Lease-expiry reconciliation (#1773): a claim increments attempt_count, a
-- first lease expiry requeues the job (bounded by BACKUP_MAX_ATTEMPTS), and a
-- done report that arrives after requeue/terminal reap but inside the late
-- grace window records its artifact flagged late instead of being fenced out.
alter table plane_backup_jobs add column if not exists attempt_count int not null default 0;
alter table plane_backup_jobs add column if not exists late boolean not null default false;
alter table plane_backup_jobs add column if not exists requeued_at timestamptz;
-- Rows already running when the column was added were claimed once already;
-- starting them at zero would grant them an extra requeue beyond the bound.
update plane_backup_jobs set attempt_count=1 where attempt_count=0 and status='running';
-- Backups are serialized infrastructure work: at most one job may be pending or
-- running. Both enqueue paths insert straight into this table, so this partial
-- unique index — not a check-then-insert read — is what makes enqueue
-- single-flight under concurrency. Handlers map its 23505 to OF_BACKUP_BUSY.
--
-- A database upgraded from a build with the old check-then-insert race may
-- already hold duplicate active rows. Keep the oldest and fail the rest, or
-- index creation would refuse to start the plane.
do $$
begin
  -- Only needed on the upgrade that first installs the index; later boots are
  -- no-ops because the index already enforces the invariant.
  if to_regclass('plane_backup_jobs_one_active') is null then
    update plane_backup_jobs j
       set status = 'failed',
           finished_at = now(),
           error = 'superseded duplicate active backup job left by a concurrent enqueue before backups were made single-flight'
     where j.id in (
       select id from (
         select id, row_number() over (order by requested_at, id) as ordinal
           from plane_backup_jobs
          where status in ('pending','running')
       ) ranked
       where ranked.ordinal > 1
     );
  end if;
end $$;
create unique index if not exists plane_backup_jobs_one_active
  on plane_backup_jobs ((true)) where status in ('pending','running');

create table if not exists plane_edge_tokens (
  token_hash text primary key,
  created_at timestamptz not null default now()
);

create table if not exists plane_teams (
  team_id text primary key,
  name text not null,
  plan text not null default 'Free',
  created_at timestamptz not null default now()
);

create table if not exists plane_members (
  login text primary key,
  credential_hash text unique not null,
  revoked_at timestamptz
);

-- Console users (multi-user sign-in). Every human who signs in to the
-- console has a row. `platform_role` decides the principal kind: owner and
-- admin act as the admin principal (master permissions, MFA and sessions
-- keyed ('admin', login)); member users act through their plane_members row
-- ('member', login), whose team grants still apply. A member user's
-- plane_members.credential_hash doubles as its session epoch: a password
-- change replaces it with a random, never-revealed value, which ends every
-- session the old one opened. Admin-kind users carry `session_epoch` for the
-- same purpose. `password_hash` is a self-describing scrypt string
-- (apps/plane/src/auth/password.ts); null means the user still signs in with
-- a legacy credential (the console password for `admin`, an `ofm_`
-- credential for a member).
create table if not exists plane_users (
  login text primary key,
  email text,
  display_name text,
  platform_role text not null check (platform_role in ('owner','admin','member')),
  password_hash text,
  password_updated_at timestamptz,
  session_epoch text not null default replace(gen_random_uuid()::text, '-', ''),
  disabled_at timestamptz,
  created_at timestamptz not null default now(),
  created_by text,
  last_sign_in_at timestamptz
);
create unique index if not exists plane_users_email
  on plane_users(lower(email)) where email is not null;
-- The installation operator becomes the first owner, `admin`, until any
-- owner exists (a later rename must not bring the row back).
insert into plane_users (login, platform_role)
  select 'admin', 'owner'
   where not exists (select 1 from plane_users where platform_role = 'owner')
  on conflict (login) do nothing;
-- Every member principal is a member user. Repeated on each boot so members
-- an older replica creates during a rolling upgrade are picked up too.
insert into plane_users (login, platform_role, disabled_at)
  select login, 'member', revoked_at from plane_members
  on conflict (login) do nothing;
-- Logins a renamed user gave up. They are never handed out again, so a new
-- user cannot pass for the old one in audit history or shared links.
create table if not exists plane_retired_logins (
  login text primary key,
  renamed_to text not null,
  retired_at timestamptz not null default now()
);
-- Invitations to become a console user (admin/invites.ts). Only the SHA-256
-- of the `ofi_` token is stored; the link is shown once. Accepting creates
-- the user with the invite's email and role (and, for a member, the team
-- grant), or adds the team grant to the existing member user that owns the
-- email. Single use; expires after seven days; an owner or admin can revoke
-- it.
create table if not exists plane_invites (
  id text primary key,
  token_hash text not null unique,
  email text not null,
  platform_role text not null check (platform_role in ('admin','member')),
  team_id text references plane_teams(team_id) on delete cascade,
  team_role text check (team_role in ('viewer','deployer','owner')),
  created_by text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  accepted_by text,
  accepted_at timestamptz,
  revoked_at timestamptz,
  check ((team_id is null) = (team_role is null)),
  check (team_id is null or platform_role = 'member')
);
create index if not exists plane_invites_created on plane_invites(created_at desc);
-- Password reset links (admin/passwordResets.ts): the SHA-256 of an `ofr_`
-- token. Self-service links (`created_by` null) last an hour, links an owner
-- or admin generates 24 hours. Using one sets the password and ends every
-- session of the user; it also spends the user's other open links.
create table if not exists plane_password_resets (
  token_hash text primary key,
  login text not null references plane_users(login) on update cascade on delete cascade,
  created_by text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz
);
create index if not exists plane_password_resets_login on plane_password_resets(login);
-- First-run setup (admin/setup.ts). One row: the installation-wide budget of
-- wrong setup tokens (5, then a 15-minute lock) and when setup completed.
-- Once `completed_at` is set, setup never opens again.
create table if not exists plane_setup_state (
  id smallint primary key default 1 check (id = 1),
  failures integer not null default 0,
  locked_until timestamptz,
  completed_at timestamptz,
  completed_by text
);

-- Member API keys (`ofp_`): personal credentials owned by one member. The
-- plaintext is returned once at creation; only its SHA-256 and a display
-- prefix are stored. `team_ids` is null for every team the member currently
-- belongs to, or a JSON array restricting the key to that subset. Effective
-- access is evaluated on every request from the member's current grants, so
-- removing a team or revoking the member needs no key rewrite.
create table if not exists plane_member_api_keys (
  id text primary key,
  login text not null references plane_members(login),
  label text not null,
  token_hash text not null unique,
  token_prefix text not null,
  scopes jsonb not null default '["*"]'::jsonb,
  team_ids jsonb,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  last_used_at timestamptz
);
create index if not exists plane_member_api_keys_login
  on plane_member_api_keys(login, created_at desc);

-- Operator policy for member API keys. `enabled=false` refuses both minting
-- and use; expiry and count caps apply to new keys, while existing keys stay
-- bounded by their own stored expiry.
create table if not exists plane_member_api_key_policy (
  id smallint primary key default 1 check (id = 1),
  enabled boolean not null default true,
  max_expiry_days integer not null default 90 check (max_expiry_days between 1 and 3650),
  max_keys_per_member integer not null default 10 check (max_keys_per_member between 1 and 100),
  updated_at timestamptz not null default now(),
  updated_by text
);
insert into plane_member_api_key_policy (id) values (1) on conflict (id) do nothing;

-- Console sign-in sessions (docs/security/authorization-inventory.md). The
-- browser holds a random 32-byte token in an HttpOnly cookie; only its
-- SHA-256 is stored, so a database read cannot replay a session. `aal` is
-- the authenticator assurance level: 1 = password/credential only, 2 = a
-- second factor. `step_up_at` is the last fresh second-factor proof; actions
-- in `grace` mode pass while it is within the policy's grace minutes
-- (apps/plane/src/stepUp/enforce.ts).
create table if not exists plane_console_sessions (
  id_hash text primary key,
  principal_kind text not null check (principal_kind in ('admin','member')),
  login text not null,
  aal smallint not null default 1 check (aal in (1,2)),
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  step_up_at timestamptz,
  expires_at timestamptz not null,
  idle_expires_at timestamptz not null,
  ip text,
  user_agent text,
  revoked_at timestamptz
);
-- The credential the session was opened with: a member's credential hash, or
-- an HMAC of the console password for the admin. A session whose fingerprint
-- no longer matches (or is null) is dead.
alter table plane_console_sessions add column if not exists credential_fingerprint text;
create index if not exists plane_console_sessions_principal
  on plane_console_sessions(principal_kind, login, created_at desc);
create index if not exists plane_console_sessions_expiry
  on plane_console_sessions(expires_at);
-- Second factors (one TOTP factor per principal; the operator is
-- ('admin','admin')). The secret is sealed with the plane secrets cipher.
-- A row with confirmed_at null is a pending enrollment (expires after 10
-- minutes). last_step is the last accepted time step: codes at or before it
-- are refused, so a code cannot be replayed.
create table if not exists plane_mfa_totp (
  principal_kind text not null check (principal_kind in ('admin','member')),
  login text not null,
  secret_sealed text not null,
  confirmed_at timestamptz,
  last_step bigint,
  created_at timestamptz not null default now(),
  primary key (principal_kind, login)
);
-- Single-use recovery codes; only a keyed hash of each code is stored.
create table if not exists plane_mfa_recovery_codes (
  principal_kind text not null check (principal_kind in ('admin','member')),
  login text not null,
  code_hash text not null,
  used_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (principal_kind, login, code_hash)
);
-- The principal a code's hash was computed for (the hash input includes
-- kind and login). Null means the row's own (principal_kind, login); a
-- rekey records the old pair here before moving the row.
alter table plane_mfa_recovery_codes add column if not exists hash_kind text;
alter table plane_mfa_recovery_codes add column if not exists hash_login text;
-- Passkeys (WebAuthn credentials) registered as a second factor; a
-- principal may hold several. `id` is the public handle used by the API;
-- `credential_id` (base64url) and `public_key` (COSE) come from the
-- authenticator. `sign_count` is the last accepted signature counter: an
-- assertion must raise it, unless the authenticator always reports zero.
create table if not exists plane_mfa_passkeys (
  id text primary key,
  principal_kind text not null check (principal_kind in ('admin','member')),
  login text not null,
  credential_id text not null unique,
  public_key bytea not null,
  sign_count bigint not null default 0,
  transports text[] not null default '{}',
  aaguid text,
  backup_eligible boolean not null default false,
  backed_up boolean not null default false,
  nickname text not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);
create index if not exists plane_mfa_passkeys_principal
  on plane_mfa_passkeys(principal_kind, login, created_at);
-- The WebAuthn user handle (base64url) the passkey was created with. It is
-- derived from the principal at registration and stored, so renaming a user
-- or moving it between principal kinds keeps its passkeys working. Rows from
-- before this column carry null: their handle is still derived from the
-- current (kind, login), and a rekey fills it in before moving them.
alter table plane_mfa_passkeys add column if not exists user_handle text;
-- Names identify who holds a passkey (the admin identity is shared), so
-- they are unique per principal.
create unique index if not exists plane_mfa_passkeys_nickname
  on plane_mfa_passkeys(principal_kind, login, lower(nickname));
-- Outstanding WebAuthn challenges. Each is bound to the console session
-- (hash) and purpose that asked for it, expires after five minutes and is
-- deleted when a response presents it, so it can be used once. Asking again
-- for the same session and purpose replaces the earlier one.
create table if not exists plane_mfa_challenges (
  challenge text primary key,
  session_id_hash text not null,
  principal_kind text not null check (principal_kind in ('admin','member')),
  login text not null,
  purpose text not null check (purpose in ('register','sign_in','step_up')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index if not exists plane_mfa_challenges_session
  on plane_mfa_challenges(session_id_hash, purpose);
-- A step-up challenge also records the catalog action and resource path it
-- was asked for; the response must name the same pair (null for the inline
-- proofs of factor removal and recovery-code regeneration).
alter table plane_mfa_challenges add column if not exists action text;
alter table plane_mfa_challenges add column if not exists resource text;
create index if not exists plane_mfa_challenges_principal
  on plane_mfa_challenges(principal_kind, login);
-- Retention drops unanswered challenges by expiry.
create index if not exists plane_mfa_challenges_expiry
  on plane_mfa_challenges(expires_at);
-- Passwordless (usernameless) passkey sign-in challenges
-- (admin/passkeySignIn.ts). No principal is known when one is issued: each
-- is bound to the hash of a random pending sign-in id the console keeps in
-- an HttpOnly cookie, expires after five minutes and is deleted when a
-- response presents it, so it is used at most once.
create table if not exists plane_passkey_sign_in_challenges (
  challenge text primary key,
  pending_hash text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index if not exists plane_passkey_sign_in_challenges_expiry
  on plane_passkey_sign_in_challenges(expires_at);
-- Second-factor attempt counters (apps/plane/src/mfa/attempts.ts). Every
-- code check is counted here before it is evaluated, so concurrent requests
-- and other plane instances share one budget. `bucket` is 'addr:<client
-- address>' (the fast lock, per principal and address) or '*' (a higher
-- ceiling per principal). A success clears the address bucket.
create table if not exists plane_mfa_attempts (
  principal_kind text not null check (principal_kind in ('admin','member')),
  login text not null,
  bucket text not null,
  failures integer not null default 0,
  window_started_at timestamptz not null default now(),
  strikes integer not null default 0,
  locked_until timestamptz,
  last_failure_at timestamptz not null default now(),
  primary key (principal_kind, login, bucket)
);
create table if not exists plane_team_members (
  team_id text not null references plane_teams(team_id) on delete cascade,
  login text not null references plane_members(login),
  role text not null check (role in ('viewer','deployer','owner')),
  primary key (login,team_id)
);

-- Existing installations created the inline role checks before `owner`
-- existed. Replace only a stale check; a fresh install already has the
-- three-role constraint and bootstrapping must not rewrite it every time.
-- Existing teams deliberately gain no owner row here: zero owners is a valid
-- documented state until an instance owner or admin assigns the first one.
do $$
begin
  if exists (
    select 1 from pg_constraint
     where conname = 'plane_invites_team_role_check'
       and pg_get_constraintdef(oid) not like '%''owner''%'
  ) then
    alter table plane_invites drop constraint plane_invites_team_role_check;
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_invites_team_role_check'
  ) then
    alter table plane_invites add constraint plane_invites_team_role_check
      check (team_role in ('viewer','deployer','owner'));
  end if;
  if exists (
    select 1 from pg_constraint
     where conname = 'plane_team_members_role_check'
       and pg_get_constraintdef(oid) not like '%''owner''%'
  ) then
    alter table plane_team_members drop constraint plane_team_members_role_check;
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_team_members_role_check'
  ) then
    alter table plane_team_members add constraint plane_team_members_role_check
      check (role in ('viewer','deployer','owner'));
  end if;
end $$;

-- Renaming a user renames its member principal; its team grants and member
-- API keys follow.
do $$
declare fk record;
begin
  for fk in
    select c.conname, c.conrelid::regclass as tbl
      from pg_constraint c
     where c.contype = 'f'
       and c.confrelid = 'plane_members'::regclass
       and c.conrelid in ('plane_team_members'::regclass, 'plane_member_api_keys'::regclass)
       and c.confupdtype <> 'c'
  loop
    execute format('alter table %s drop constraint %I', fk.tbl, fk.conname);
    execute format(
      'alter table %s add constraint %I foreign key (login) references plane_members(login) on update cascade',
      fk.tbl, fk.conname
    );
  end loop;
end $$;

create table if not exists plane_team_quotas (
  team_id text primary key references plane_teams(team_id) on delete cascade,
  requests_month bigint not null default 100000000 check (requests_month >= 0),
  cpu_ms_month bigint not null default 3600000000 check (cpu_ms_month >= 0),
  -- NULL means unlimited. A missing row still falls back to the default cap.
  workers_max integer default 100 check (workers_max >= 0)
);

alter table plane_team_quotas alter column workers_max drop not null;

create table if not exists plane_hyperdrives (
  hyperdrive_id text primary key,
  team_id text not null,
  cluster_id text not null,
  name text not null,
  origin text not null,
  caching boolean not null default true,
  credential_user text,
  credential_password text,
  credential_version bigint not null default 1,
  created_at timestamptz not null default now(),
  unique (team_id, cluster_id, name)
);

alter table plane_hyperdrives add column if not exists credential_user text;
alter table plane_hyperdrives add column if not exists credential_password text;
alter table plane_hyperdrives add column if not exists credential_version bigint not null default 1;

create table if not exists plane_pg_tenants (
  pg_id text primary key,
  team_id text not null,
  cluster_id text not null,
  name text not null,
  endpoint text not null,
  tenant_slug text not null,
  read_only boolean not null default false,
  credential_token text,
  credential_version bigint not null default 1,
  created_at timestamptz not null default now(),
  unique (team_id, cluster_id, name)
);

alter table plane_pg_tenants add column if not exists read_only boolean not null default false;
alter table plane_pg_tenants add column if not exists credential_token text;
alter table plane_pg_tenants add column if not exists credential_version bigint not null default 1;

create table if not exists plane_workers (
  id text primary key,
  team_id text not null,
  cluster_id text not null,
  name text not null,
  runtime text not null default 'OF',
  status text not null default 'ACTIVE',
  active_version_id text,
  entrypoint text not null default 'src/index.ts',
  compatibility_date text not null default '2025-01-01',
  status_reason text,
  unique (team_id, cluster_id, name)
);

alter table plane_workers add column if not exists creation_key uuid;
alter table plane_workers add column if not exists creation_template jsonb;
alter table plane_workers add column if not exists project_name text;
alter table plane_workers add column if not exists environment_name text;
alter table plane_workers add column if not exists vars_revision bigint not null default 0;
-- Cross-cell placement fencing generation emitted into compute.desired. Zero
-- means no move has committed and stays off the wire; the upper bound is the
-- JavaScript safe-integer maximum the runtime verifier accepts.
alter table plane_workers add column if not exists placement_generation bigint not null default 0;
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_workers_placement_generation_check'
       and conrelid = 'plane_workers'::regclass
       and connamespace = current_schema()::regnamespace
  ) then
    alter table plane_workers add constraint plane_workers_placement_generation_check
      check (placement_generation >= 0 and placement_generation <= 9007199254740991);
  end if;
end $$;
-- Gradual/percentage deployments: jsonb array of {"versionId","percentage"}
-- (integer weights totalling 100). NULL = the single-active-version model;
-- active_version_id remains the primary member whose worker-level config
-- the snapshot renders. Write-side validation lives in the activation
-- transaction (sum/unique/membership), atomically with publication.
alter table plane_workers add column if not exists traffic_split jsonb;
-- Operator-defined labels on a Worker. Plane-only metadata: never included in
-- cell snapshots or routing. Validation lives in workerLabels.ts; the default
-- backfills existing rows on upgrade.
alter table plane_workers add column if not exists labels jsonb not null default '{}'::jsonb;
-- The legacy plane_workers_project_environment index is dropped by the
-- projects block below (names are now unique per environment); never recreate it.
alter table plane_workers alter column compatibility_date set default '2025-01-01';
-- The vrt→of rename changed the runtime label inside `create table if not
-- exists`, which never re-applies on an upgraded database: those keep the
-- pre-rename column default, so every worker inserted after the upgrade was
-- stamped 'VRT' — joining the pre-upgrade rows that already carried it. The
-- cell projection selects runtime='OF', making all of them invisible to
-- compute.desired. The label is purely descriptive (this plane operates
-- exactly one worker runtime and no write path ever sets the column
-- explicitly), so re-pinning the default and relabeling the legacy rows is
-- lossless and converges on first boot after the upgrade.
alter table plane_workers alter column runtime set default 'OF';
update plane_workers set runtime='OF' where runtime='VRT';

create table if not exists plane_worker_tokens (
  id uuid primary key default gen_random_uuid(),
  cell_id text not null,
  worker_id text not null references plane_workers(id) on delete cascade,
  label text not null,
  scopes text[] not null,
  token_hash text not null unique,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
create index if not exists plane_worker_tokens_owner on plane_worker_tokens(worker_id,created_at desc);

-- Deploy-hook secret URLs: one row per issued hook token. Only the SHA-256
-- hash of the secret is stored; the plaintext secret is returned once at
-- creation and thereafter exists only in the caller's hands (the URL is the
-- credential). Revocation is a timestamp, never a delete, so usage history
-- survives. target_id is the Worker id (`team:name`) or container id. It is
-- deliberately not a foreign key: the target kind is polymorphic, containers
-- soft-delete their rows, and audit rows may outlive a team. Every lifecycle
-- deletion path instead stamps revoked_at in the same transaction, because
-- worker/team/cell ids can be reused and a live hook must never attach to a
-- later incarnation.
create table if not exists plane_deploy_hooks (
  id text primary key,
  target_kind text not null check (target_kind in ('worker', 'app')),
  target_id text not null,
  team_id text not null,
  cell_id text not null,
  label text not null,
  token_hash text not null unique,
  created_by text,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index if not exists plane_deploy_hooks_target
  on plane_deploy_hooks(target_kind, target_id, created_at desc);

create table if not exists plane_versions (
  version_id text primary key,
  worker_id text not null references plane_workers(id) on delete cascade,
  bundle_sha256 text not null,
  bindings_fingerprint text not null,
  status text not null default 'UPLOADED'
    check (status in ('UPLOADED','ACTIVE','SUPERSEDED','FAILED')),
  status_reason text,
  row jsonb not null,
  created_at timestamptz not null default now(),
  unique (worker_id, bundle_sha256, bindings_fingerprint)
);
create index if not exists plane_versions_worker_created
  on plane_versions (worker_id, created_at desc, version_id desc);
create index if not exists plane_versions_worker_rowid
  on plane_versions (worker_id, (row->>'id'));
create index if not exists plane_versions_bundle_sha
  on plane_versions (bundle_sha256);

-- For keepVars=false versions created with an expected vars revision, activation
-- re-checks it before replacing the worker's text variables. Cleared once the
-- version activates so later rollbacks are not permanently pinned to it.
alter table plane_versions add column if not exists expected_vars_revision bigint;

-- Wire storage targets captured when a version binds a newly managed KV namespace.
alter table plane_versions add column if not exists kv_binding_routes jsonb not null default '{}';

create table if not exists plane_publications (
  id uuid primary key default gen_random_uuid(),
  cell_id text not null,
  revision bigint not null,
  envelope jsonb not null,
  payload_digest text not null,
  envelope_digest text not null,
  cause text not null,
  worker_id text,
  version_id text,
  published_by_id text,
  published_by_source text not null default 'USER',
  issued_at timestamptz not null,
  expires_at timestamptz not null,
  ack_status text not null default 'PENDING'
    check (ack_status in ('PENDING','ACKED','SUPERSEDED','EXPIRED','APPLIED','REJECTED','PARTIAL')),
  acked_at timestamptz,
  ack_revision bigint,
  ack_envelope_digest text,
  ack_reason text,
  ack_tenant_failures jsonb,
  unique (cell_id, revision)
);
alter table plane_publications add column if not exists scoped_worker_env boolean not null default false;
-- True once the asset bindings in `envelope` have a row in
-- plane_publication_assets. Rows written before that side table existed start
-- false, are extracted once by the post-commit backfill, then never expanded again.
alter table plane_publications add column if not exists assets_indexed boolean not null default false;
-- Enrollment time was added after cells already existed. Add it nullable first
-- so existing rows can be backfilled from evidence instead of the ADD COLUMN
-- default, then enforce the same shape a fresh install gets.
alter table plane_cells add column if not exists created_at timestamptz;
-- Approximate enrollment time for cells that predate this column: the earliest
-- of the first cell token and the first publication, or now() when no evidence
-- remains. Only null rows are touched, so re-applying the schema preserves
-- recorded enrollment times.
update plane_cells c
   set created_at = coalesce(
         least(
           (select min(t.created_at) from plane_cell_tokens t where t.cell_id = c.cell_id),
           (select min(p.issued_at) from plane_publications p where p.cell_id = c.cell_id)
         ),
         now()
       )
 where c.created_at is null;
alter table plane_cells alter column created_at set default now();
alter table plane_cells alter column created_at set not null;
create index if not exists plane_publications_legacy_env on plane_publications (cell_id,revision) where not scoped_worker_env;
create index if not exists plane_publications_applied on plane_publications (cell_id,revision desc) where ack_status='APPLIED';
create index if not exists plane_publications_cell_rev on plane_publications (cell_id, revision desc);
-- The job sweeper resolves PENDING rows past their signature deadline; this
-- partial index keeps that sweep proportional to stale rows, not table size.
create index if not exists plane_publications_expires_pending on plane_publications (expires_at) where ack_status='PENDING';

create index if not exists plane_publications_worker_rev on plane_publications (cell_id, worker_id, revision desc);
create index if not exists plane_publications_version
  on plane_publications (version_id) where version_id is not null;

-- Asset manifests named by a retained publication, extracted at publish time.
-- Asset retention asks only this narrow table instead of expanding every
-- stored envelope on every pass. Rows belong to the publication and disappear
-- with it.
create table if not exists plane_publication_assets (
  publication_id uuid not null references plane_publications(id) on delete cascade,
  team_id text not null,
  digest text not null,
  primary key (publication_id, team_id, digest)
);
create index if not exists plane_publication_assets_manifest
  on plane_publication_assets (team_id, digest);

-- Publications written before the side table existed carry their asset
-- references only inside `envelope`. They are extracted after this schema
-- transaction commits, in small batches (publicationAssetBackfill.ts), so an
-- upgrade never expands every stored envelope while holding the
-- plane_publications locks taken above. Until a row is indexed, asset
-- retention falls back to its envelope. This partial index lets the batches
-- and that fallback find unindexed rows without scanning the whole table.
create index if not exists plane_publications_assets_unindexed
  on plane_publications (id) where not assets_indexed;

create table if not exists plane_vars (
  worker_id text not null references plane_workers(id) on delete cascade,
  key text not null,
  value text not null,
  primary key (worker_id, key)
);

create table if not exists plane_secrets (
  worker_id text not null references plane_workers(id) on delete cascade,
  key text not null,
  value text not null,
  primary key (worker_id, key)
);

create table if not exists plane_hostnames (
  id text primary key,
  hostname text not null,
  worker_id text not null references plane_workers(id) on delete cascade,
  status text not null default 'VERIFIED',
  kind text not null default 'CUSTOM',
  -- Reserved for the custom-domain verification lifecycle (M7). They are
  -- nullable because rows written before that state machine exists have no
  -- honest verification timestamps or errors to backfill.
  verification_error text,
  verified_at timestamptz,
  last_checked_at timestamptz,
  unique (hostname, worker_id)
);

alter table plane_hostnames add column if not exists route_enabled boolean not null default true;
alter table plane_hostnames add column if not exists route_revision bigint;
alter table plane_hostnames add column if not exists verification_token text;
alter table plane_hostnames add column if not exists verification_expires_at timestamptz;
alter table plane_hostnames add column if not exists verification_error text;
alter table plane_hostnames add column if not exists verified_at timestamptz;
alter table plane_hostnames add column if not exists last_checked_at timestamptz;
-- TLS verification lifecycle (active probe verdicts). All nullable: rows
-- that were never probed have no honest TLS state to backfill. tls_status is
-- ACTIVE/PENDING/FAILED; tls_error_kind is the coarse machine class of the
-- last failure; cert_expires_at records the expiry of the certificate the
-- last probe actually observed, whether or not the probe passed.
alter table plane_hostnames add column if not exists tls_status text;
alter table plane_hostnames add column if not exists tls_error text;
alter table plane_hostnames add column if not exists tls_error_kind text;
alter table plane_hostnames add column if not exists tls_checked_at timestamptz;
alter table plane_hostnames add column if not exists cert_expires_at timestamptz;
-- Operator remediation metadata derived from the persisted verdict. A probe
-- whose outcome is unknown never rewrites these fields; only a completed
-- handshake classification may set or clear them.
alter table plane_hostnames add column if not exists tls_action_required boolean not null default false;
alter table plane_hostnames add column if not exists tls_next_retry_at timestamptz;
-- The TLS verification sweep orders eligible custom hostnames by their last
-- probe on every pass. Keep that ordering inside a partial index so a large
-- hostname fleet does not sort unrelated or ineligible rows each interval.
create index if not exists plane_hostnames_tls_sweep
  on plane_hostnames (tls_checked_at asc nulls first)
  where kind='CUSTOM' and status='VERIFIED' and route_enabled;

-- Certificates imported from an operator's existing Traefik acme.json store.
-- The private key is sealed with PLANE_SECRETS_KEY exactly like worker
-- secrets. A row is an accelerator while the normal ACME resolvers renew in
-- the background: the tls-materializer stops loading it once it enters the
-- takeover window, so the resolver issues a fresh certificate before expiry.
create table if not exists plane_certificates (
  fingerprint text primary key check (fingerprint ~ '^[0-9a-f]{64}$'),
  hostnames text[] not null check (cardinality(hostnames) > 0),
  -- Configured hostnames this certificate was imported for. `hostnames` keeps
  -- every SAN so a wildcard certificate remains usable for new names; this
  -- column is what the operator asked the import to cover.
  matched_hostnames text[] not null default '{}',
  certificate_pem text not null,
  private_key_enc text not null,
  source text not null default 'ACME_JSON',
  source_resolver text,
  not_before timestamptz not null,
  not_after timestamptz not null,
  imported_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table plane_certificates
  add column if not exists matched_hostnames text[] not null default '{}';
create index if not exists plane_certificates_not_after on plane_certificates (not_after);

-- Team-owned client certificates for outbound mTLS bindings. The public chain
-- is retained because the trusted egress path needs to present it; the private
-- key is write-only through the management API and must always be v2 sealed.
-- `revision` bumps on rotation so later render-input/snapshot integration can
-- propagate replacement and deletion through the normal publication path.
create table if not exists plane_mtls_certificates (
  certificate_id text primary key check (certificate_id ~ '^[a-z0-9]{26}$'),
  team_id text not null references plane_teams(team_id) on delete cascade,
  name text not null check (length(name) between 1 and 100),
  fingerprint text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  subject text not null,
  issuer text not null,
  serial_number text not null,
  certificate_pem text not null,
  private_key_enc text not null check (private_key_enc like 'enc:v2:%'),
  chain_certificates integer not null check (chain_certificates between 1 and 10),
  not_before timestamptz not null,
  not_after timestamptz not null,
  revision bigint not null default 1 check (revision > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (team_id, name),
  unique (team_id, fingerprint)
);
create index if not exists plane_mtls_certificates_team_expiry
  on plane_mtls_certificates (team_id, not_after);

-- GitHub App installation metadata for managed push deploys. Secret material
-- is never stored in the plane database: the *_secret_ref columns are pointers
-- to externally mounted files (`file:/run/secrets/...`) or to an environment
-- variable containing such a path (`env-file:GITHUB_..._FILE`). The runner
-- resolves them only inside the trusted control-plane boundary.
--
-- The v1 runtime mounts exactly one credential pair (one app private key file,
-- one webhook secret file) for every installation, so all ACTIVE rows must
-- share one (app_id, private_key_secret_ref, webhook_secret_ref) tuple. That
-- invariant is deliberately NOT a schema constraint: the shared tuple value
-- is not fixed in advance, so no UNIQUE index can express it, and the
-- restriction belongs to the current single-credential runtime rather than
-- the data model. It is enforced transactionally at the write path — see
-- upsertGitInstallation in gitDeployments.ts.
create table if not exists plane_github_installations (
  installation_id text primary key check (installation_id ~ '^[0-9]{1,39}$'),
  app_id text not null check (app_id ~ '^[0-9]{1,39}$'),
  account_login text not null check (length(account_login) between 1 and 100),
  account_type text not null check (account_type in ('User','Organization')),
  status text not null default 'ACTIVE' check (status in ('ACTIVE','SUSPENDED','REMOVED')),
  private_key_secret_ref text not null,
  webhook_secret_ref text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (
    length(private_key_secret_ref) <= 518
    and (
      private_key_secret_ref ~ '^file:/[^[:space:]]+$'
      or private_key_secret_ref ~ '^env-file:[A-Z][A-Z0-9_]{0,127}$'
    )
  ),
  check (
    length(webhook_secret_ref) <= 518
    and (
      webhook_secret_ref ~ '^file:/[^[:space:]]+$'
      or webhook_secret_ref ~ '^env-file:[A-Z][A-Z0-9_]{0,127}$'
    )
  )
);

-- One active repository binding per worker. Repository owner/name comparisons
-- are lowercased because GitHub names are case-insensitive; branches remain
-- exact because git refs are case-sensitive. The composite worker FK keeps the
-- denormalized team/cell/name scope consistent with the authoritative worker.
create table if not exists plane_git_repositories (
  binding_id text primary key check (binding_id ~ '^[a-z0-9]{26}$'),
  installation_id text not null references plane_github_installations(installation_id),
  team_id text not null,
  cell_id text not null,
  worker_id text not null references plane_workers(id) on delete cascade,
  worker_name text not null,
  repo_owner text not null check (repo_owner ~ '^[A-Za-z0-9][A-Za-z0-9-]{0,38}$'),
  repo_name text not null check (repo_name ~ '^[A-Za-z0-9._-]{1,100}$'),
  branch text not null check (length(branch) between 1 and 255 and branch !~ '[[:space:]]'),
  root_directory text not null default '.' check (length(root_directory) between 1 and 1024),
  watch_paths text[] not null default '{}',
  install_command text check (install_command is null or length(install_command) <= 1024),
  build_command text check (build_command is null or length(build_command) <= 1024),
  status text not null default 'ACTIVE' check (status in ('ACTIVE','DISABLED')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint plane_git_repositories_worker_unique unique (worker_id),
  constraint plane_git_repositories_worker_scope_fk
    foreign key (team_id, cell_id, worker_name)
    references plane_workers(team_id, cluster_id, name) on delete cascade,
  check (worker_id = team_id || ':' || worker_name)
);
-- Repository/root uniqueness is the provider-aware
-- plane_git_repositories_source_root_unique index created after the provider
-- columns below.
drop index if exists plane_git_repositories_repo_unique;

-- Immutable deployment-job snapshots. Build inputs are copied from the binding
-- at enqueue time so reconnecting/editing a binding cannot mutate a queued job.
create table if not exists plane_git_deployments (
  deployment_id text primary key check (deployment_id ~ '^[a-z0-9]{26}$'),
  binding_id text references plane_git_repositories(binding_id) on delete set null,
  delivery_id text not null check (length(delivery_id) between 1 and 255),
  installation_id text not null references plane_github_installations(installation_id),
  team_id text not null,
  cell_id text not null,
  worker_id text not null references plane_workers(id) on delete cascade,
  worker_name text not null,
  repo_owner text not null,
  repo_name text not null,
  branch text not null,
  ref text not null check (length(ref) between 1 and 512),
  commit_sha text not null check (commit_sha ~ '^[0-9a-f]{40}$'),
  before_commit_sha text check (before_commit_sha is null or before_commit_sha ~ '^[0-9a-f]{40}$'),
  actor_login text check (actor_login is null or length(actor_login) <= 100),
  root_directory text not null default '.' check (length(root_directory) between 1 and 1024),
  install_command text check (install_command is null or length(install_command) <= 1024),
  build_command text check (build_command is null or length(build_command) <= 1024),
  status text not null default 'QUEUED'
    check (status in ('QUEUED','CLONING','BUILDING','UPLOADING','DEPLOYING','VERIFYING','SUCCEEDED','FAILED','SUPERSEDED','CANCELED','SKIPPED')),
  error_code text check (error_code is null or error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  error_message text check (error_message is null or length(error_message) <= 2048),
  artifact_digest text check (artifact_digest is null or artifact_digest ~ '^[0-9a-f]{64}$'),
  version_id text check (version_id is null or length(version_id) between 1 and 128),
  plane_revision bigint check (plane_revision is null or plane_revision >= 1),
  log_ref text check (log_ref is null or length(log_ref) <= 1024),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  runner_id text check (runner_id is null or length(runner_id) <= 128),
  attempt_count integer not null default 0 check (attempt_count >= 0),
  superseded_by_deployment_id text references plane_git_deployments(deployment_id) on delete set null,
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  cancel_requested_at timestamptz,
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint plane_git_deployments_worker_scope_fk
    foreign key (team_id, cell_id, worker_name)
    references plane_workers(team_id, cluster_id, name) on delete cascade,
  check (worker_id = team_id || ':' || worker_name),
  check (
    finished_at is null
    or status in ('SUCCEEDED','FAILED','SUPERSEDED','CANCELED')
  )
);
-- Lease columns are additive for deployments created before runner fencing.
-- Existing in-flight rows receive one conservative fifteen-minute compatibility
-- lease; expiry reconciliation never treats a missing lease as ownership proof.
alter table plane_git_deployments
  add column if not exists lease_expires_at timestamptz;
alter table plane_git_deployments
  add column if not exists heartbeat_at timestamptz;
alter table plane_git_deployments
  add column if not exists cancel_requested_at timestamptz;
-- Activation baseline captured when a runner claims the job. NULL is a valid
-- first-deployment baseline, so the column alone is not a presence flag; every
-- new claim writes it (possibly NULL) and lease requeue clears it for capture
-- by the next claim.
alter table plane_git_deployments
  add column if not exists baseline_active_version_id text;
-- Rows already in flight when this column is introduced cannot recover their
-- historical claim-time baseline. They intentionally fail closed at the
-- activation fence unless the active version is still NULL; a requeued or newly
-- claimed job captures a real baseline.
update plane_git_deployments
   set lease_expires_at = now() + interval '15 minutes',
       heartbeat_at = coalesce(heartbeat_at, updated_at)
 where status in ('CLONING','BUILDING','UPLOADING','DEPLOYING','VERIFYING')
   and runner_id is not null
   and lease_expires_at is null;
create unique index if not exists plane_git_deployments_delivery_worker
  on plane_git_deployments (delivery_id, worker_id);
alter table plane_git_deployments drop constraint if exists plane_git_deployments_delivery_id_key;
create index if not exists plane_git_deployments_queue
  on plane_git_deployments (created_at, deployment_id) where status = 'QUEUED';
create index if not exists plane_git_deployments_worker_created
  on plane_git_deployments (worker_id, created_at desc);
create index if not exists plane_git_deployments_binding_created
  on plane_git_deployments (binding_id, created_at desc);
create index if not exists plane_git_deployments_lease_expiry
  on plane_git_deployments (lease_expires_at)
  where status in ('CLONING','BUILDING','UPLOADING','DEPLOYING','VERIFYING')
    and lease_expires_at is not null;
-- A retried/alternate delivery for the same queued commit must not create a
-- second pending deployment for the worker.
create unique index if not exists plane_git_deployments_worker_commit_queued
  on plane_git_deployments (worker_id, commit_sha) where status = 'QUEUED';
-- Push ordering (ancestor-or-equal and exact-redelivery checks) is scoped by
-- binding and ref; these indexes keep those lookups off full history scans.
create index if not exists plane_git_deployments_binding_ref_commit
  on plane_git_deployments (binding_id, ref, commit_sha);
create index if not exists plane_git_deployments_binding_ref_before
  on plane_git_deployments (binding_id, ref, before_commit_sha);
create index if not exists plane_git_deployments_binding_ref_created
  on plane_git_deployments (binding_id, ref, created_at desc, deployment_id desc);

-- State transitions carry bounded metadata. Stage captures are stored separately.
-- Changed-file routing: a service may add repository-relative globs beyond its
-- root directory. The API bounds the list to 20 unique paths.
alter table plane_git_repositories add column if not exists watch_paths text[] not null default '{}';
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'plane_git_repositories_watch_paths_check'
  ) then
    alter table plane_git_repositories
      add constraint plane_git_repositories_watch_paths_check
      check (array_length(watch_paths, 1) is null or array_length(watch_paths, 1) <= 20);
  end if;
end $$;

-- Git build inputs are sealed separately from the Worker runtime environment.
alter table plane_git_repositories add column if not exists build_environment text;
alter table plane_git_repositories add column if not exists build_env_revision text;
alter table plane_git_deployments add column if not exists build_environment text;

create table if not exists plane_git_deployment_events (
  event_id bigserial primary key,
  deployment_id text not null references plane_git_deployments(deployment_id) on delete cascade,
  state text not null
    check (state in ('QUEUED','CLONING','BUILDING','UPLOADING','DEPLOYING','VERIFYING','SUCCEEDED','FAILED','SUPERSEDED','CANCELED','SKIPPED')),
  step text not null default '' check (length(step) <= 64),
  message text check (message is null or length(message) <= 2048),
  log_ref text check (log_ref is null or length(log_ref) <= 1024),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now()
);
create index if not exists plane_git_deployment_events_deployment
  on plane_git_deployment_events (deployment_id, event_id);

-- Captures are redacted by the runner and expire under the plane log policy.
create table if not exists plane_git_stage_logs (
  deployment_id text not null references plane_git_deployments(deployment_id) on delete cascade,
  attempt integer not null check(attempt>0),
  stage text not null,
  stdout text not null,
  stderr text not null,
  truncated boolean not null,
  created_at timestamptz not null default now(),
  primary key (deployment_id,attempt,stage),
  check(octet_length(stdout)+octet_length(stderr)<=4194304)
);
create index if not exists plane_git_stage_logs_retention on plane_git_stage_logs(created_at);

-- Receipts make GitHub delivery ids idempotency keys even when a push is a
-- no-op (wrong branch/repository). Payloads are deliberately not persisted.
create table if not exists plane_git_webhook_deliveries (
  delivery_id text primary key check (length(delivery_id) between 1 and 255),
  event_type text not null check (length(event_type) between 1 and 100),
  installation_id text check (installation_id is null or installation_id ~ '^[0-9]{1,39}$'),
  repo_owner text,
  repo_name text,
  ref text,
  branch text,
  commit_sha text,
  outcome text not null check (outcome in (
    'RECEIVED','ENQUEUED','DEDUPLICATED','SKIPPED','IGNORED_EVENT','IGNORED_REF',
    'IGNORED_DELETION','IGNORED_REPOSITORY','IGNORED_BRANCH'
  )),
  binding_id text references plane_git_repositories(binding_id) on delete set null,
  deployment_id text references plane_git_deployments(deployment_id) on delete set null,
  received_at timestamptz not null default now(),
  processed_at timestamptz
);

-- Receipt snapshot includes jobs reused from an earlier delivery. Legacy
-- receipts have NULL here and callers fall back to their single deployment_id.
alter table plane_git_webhook_deliveries add column if not exists deployment_ids text[];
create index if not exists plane_git_webhook_deliveries_received
  on plane_git_webhook_deliveries (received_at, outcome);

-- SKIPPED is the changed-file routing outcome: a complete changed-file set
-- proved this service had no relevant change, so it is recorded in history
-- without queueing runner work. Older databases keep their original check
-- constraints, so widen each one in place.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_deployments_status_check'
       and pg_get_constraintdef(oid) like '%SKIPPED%'
  ) then
    alter table plane_git_deployments drop constraint if exists plane_git_deployments_status_check;
    alter table plane_git_deployments add constraint plane_git_deployments_status_check
      check (status in ('QUEUED','CLONING','BUILDING','UPLOADING','DEPLOYING','VERIFYING','SUCCEEDED','FAILED','SUPERSEDED','CANCELED','SKIPPED'));
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_deployment_events_state_check'
       and pg_get_constraintdef(oid) like '%SKIPPED%'
  ) then
    alter table plane_git_deployment_events drop constraint if exists plane_git_deployment_events_state_check;
    alter table plane_git_deployment_events add constraint plane_git_deployment_events_state_check
      check (state in ('QUEUED','CLONING','BUILDING','UPLOADING','DEPLOYING','VERIFYING','SUCCEEDED','FAILED','SUPERSEDED','CANCELED','SKIPPED'));
  end if;
end $$;

-- Git provider dispatch. Every row written before this column existed is a
-- GitHub row, so the additive default keeps existing bindings, queued jobs and
-- receipts working unchanged. The database only pins the id shape; the set of
-- supported providers is the plane's provider registry (gitProviders/), so a
-- new provider never needs a constraint rewrite.
alter table plane_git_repositories add column if not exists provider text not null default 'github';
alter table plane_git_deployments add column if not exists provider text not null default 'github';
alter table plane_git_webhook_deliveries add column if not exists provider text not null default 'github';
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'plane_git_repositories_provider_check'
  ) then
    alter table plane_git_repositories
      add constraint plane_git_repositories_provider_check
      check (provider ~ '^[a-z][a-z0-9-]{1,31}$');
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_git_deployments_provider_check'
  ) then
    alter table plane_git_deployments
      add constraint plane_git_deployments_provider_check
      check (provider ~ '^[a-z][a-z0-9-]{1,31}$');
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_git_webhook_deliveries_provider_check'
  ) then
    alter table plane_git_webhook_deliveries
      add constraint plane_git_webhook_deliveries_provider_check
      check (provider ~ '^[a-z][a-z0-9-]{1,31}$');
  end if;
end $$;

-- Self-hosted forge connections (GitLab, Gitea). A connection is the
-- non-GitHub analogue of a GitHub App installation: a validated https base
-- URL plus an access token and a webhook secret, both sealed with the plane
-- secrets cipher (`enc:v2:`). Tokens are never returned by the API and are
-- only handed to a trusted git-runner inside a claimed job.
create table if not exists plane_git_connections (
  connection_id text primary key check (connection_id ~ '^gc[a-z0-9]{24}$'),
  provider text not null check (provider in ('gitlab','gitea')),
  display_name text not null check (length(display_name) between 1 and 100),
  base_url text not null check (
    length(base_url) between 9 and 2048
    and base_url ~ '^https://[^/?#@[:space:]]+(/[^?#[:space:]]*)?$'
    and base_url !~ '/$'
  ),
  token_username text check (
    token_username is null or token_username ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$'
  ),
  access_token text not null,
  webhook_secret text not null,
  status text not null default 'ACTIVE' check (status in ('ACTIVE','SUSPENDED','REMOVED')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Repositories and jobs are scoped either by a GitHub App installation or by
-- a forge connection, never both. Existing rows are GitHub rows with an
-- installation, so they already satisfy the scope check.
alter table plane_git_repositories alter column installation_id drop not null;
alter table plane_git_repositories add column if not exists connection_id text
  references plane_git_connections(connection_id);
alter table plane_git_deployments alter column installation_id drop not null;
alter table plane_git_deployments add column if not exists connection_id text
  references plane_git_connections(connection_id);
alter table plane_git_webhook_deliveries add column if not exists connection_id text;
-- The original inline owner/name checks are GitHub-shaped; GitLab namespaces
-- contain `/`. Replace them with provider-aware named checks.
alter table plane_git_repositories drop constraint if exists plane_git_repositories_repo_owner_check;
alter table plane_git_repositories drop constraint if exists plane_git_repositories_repo_name_check;
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'plane_git_repositories_scope_check'
  ) then
    alter table plane_git_repositories
      add constraint plane_git_repositories_scope_check
      check (
        (provider = 'github' and installation_id is not null and connection_id is null)
        or (provider <> 'github' and installation_id is null and connection_id is not null)
      );
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_git_deployments_scope_check'
  ) then
    alter table plane_git_deployments
      add constraint plane_git_deployments_scope_check
      check (
        (provider = 'github' and installation_id is not null and connection_id is null)
        or (provider <> 'github' and installation_id is null and connection_id is not null)
      );
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_git_repositories_repo_shape_check'
  ) then
    alter table plane_git_repositories
      add constraint plane_git_repositories_repo_shape_check
      check (
        case when provider = 'github' then
          repo_owner ~ '^[A-Za-z0-9][A-Za-z0-9-]{0,38}$'
          and repo_name ~ '^[A-Za-z0-9._-]{1,100}$'
        else
          length(repo_owner) between 1 and 255
          and repo_owner ~ '^[A-Za-z0-9_][A-Za-z0-9_./-]*$'
          and repo_owner !~ '(^|/)\.\.?(/|$)'
          and repo_owner !~ '//'
          and repo_name ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}$'
        end
      );
  end if;
end $$;
-- Independent roots can build the same push for different Workers; the same
-- owner/name on two different forges are different repositories.
drop index if exists plane_git_repositories_repo_root_unique;
create unique index if not exists plane_git_repositories_source_root_unique
  on plane_git_repositories (
    provider, coalesce(connection_id, ''), lower(repo_owner), lower(repo_name), branch,
    root_directory
  );

create table if not exists plane_asset_objects (
  team_id text not null,
  digest text not null,
  bytes bigint not null check (bytes >= 0),
  created_at timestamptz not null default now(),
  -- Latest upload, manifest-claim, or publication use. GC treats a timestamp
  -- inside the retention window as a pin; older timestamps age out normally
  -- once no retained publication/manifest references the object.
  last_referenced_at timestamptz,
  primary key (team_id, digest)
);

create table if not exists plane_asset_manifests (
  team_id text not null,
  digest text not null,
  total_bytes bigint not null default 0,
  objects jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  -- Refreshed when the manifest is claimed and in the same transaction as a
  -- publication that references it. The row lock ordering this creates is the
  -- GC/publication serialization point for first use of an expired manifest.
  last_referenced_at timestamptz,
  primary key (team_id, digest)
);

alter table plane_asset_objects
  add column if not exists last_referenced_at timestamptz;
alter table plane_asset_manifests
  add column if not exists last_referenced_at timestamptz;

create table if not exists plane_bundle_objects (
  digest text primary key,
  bytes bigint not null,
  created_at timestamptz not null default now(),
  last_referenced_at timestamptz not null default now()
);
create index if not exists plane_bundle_objects_last_referenced
  on plane_bundle_objects (last_referenced_at);

-- Physical byte deletions that remain after the registry row and all quota
-- claims were removed atomically. There is deliberately no foreign key to
-- plane_bundle_objects: the registry row must already be gone. Retention
-- retries the object-store delete while this row survives, then removes it;
-- a crash after a successful byte delete is therefore safe because backends
-- treat deleting an absent content-addressed object as idempotent.
create table if not exists plane_bundle_object_deletions (
  digest text primary key,
  created_at timestamptz not null default now()
);

-- Private source maps keyed by the owning Worker and bundle artifact they
-- describe. They are read only by the log-ingest remapper, never by
-- cell/worker ingress routes, and cascade away with the worker or bundle
-- registry row (unreferenced GC). Worker scoping keeps a shared bundle digest
-- from letting one tenant overwrite another tenant's mappings.
create table if not exists plane_bundle_source_maps (
  worker_id text not null references plane_workers(id) on delete cascade,
  bundle_sha256 text not null references plane_bundle_objects(digest) on delete cascade,
  sha256 text not null,
  bytes integer not null check (bytes >= 0),
  source_map text not null,
  created_at timestamptz not null default now(),
  primary key (worker_id, bundle_sha256)
);
create index if not exists plane_bundle_source_maps_bundle
  on plane_bundle_source_maps (bundle_sha256);

-- Per-team distinct bundle bytes currently charged against the team's
-- bundle quota (teamBundleQuotas.ts). A row lives from first use until
-- bundle retention atomically removes the registry row and its claims. The
-- physical byte delete can finish asynchronously after that commit, but those
-- bytes are already unreachable and are no longer charged.
create table if not exists plane_team_bundles (
  team_id text not null,
  digest text not null,
  bytes bigint not null check (bytes >= 0),
  created_at timestamptz not null default now(),
  primary key (team_id, digest)
);
create index if not exists plane_team_bundles_digest
  on plane_team_bundles (digest);

-- Durable completion marker for the legacy bundle-claim backfill
-- (teamBundleQuotas.ts). A row means the team's surviving versions have been
-- folded into plane_team_bundles under the team lock, so later admissions do
-- not repeat the history scan. Version admission while quota enforcement is
-- disabled deletes the row, so re-enabling the quota backfills the versions
-- created while it was off.
create table if not exists plane_team_bundle_backfills (
  team_id text primary key,
  completed_at timestamptz not null default now()
);

create table if not exists plane_vectorize_indexes (
  index_id text primary key,
  team_id text not null,
  cluster_id text not null,
  name text not null,
  dimensions integer not null check (dimensions between 1 and 1536),
  metric text not null check (metric in ('cosine','euclidean','dot-product')),
  created_at timestamptz not null default now(),
  unique (team_id, cluster_id, name)
);

create table if not exists plane_secrets_store (
  team_id text not null,
  store_id text not null,
  secret_name text not null,
  value text not null,
  updated_at timestamptz not null default now(),
  primary key (team_id, store_id, secret_name)
);

alter table plane_secrets_store add column if not exists config_etag uuid not null default gen_random_uuid();

create table if not exists plane_flagship_apps (
  team_id text not null,
  app_id text not null,
  config text not null,
  updated_at timestamptz not null default now(),
  primary key (team_id, app_id)
);

create table if not exists plane_cell_ops (
  id text primary key,
  seq bigserial unique,
  cell_id text not null,
  worker_id text,
  resource_key text not null default '',
  kind text not null,
  payload jsonb not null,
  status text not null default 'PENDING',
  result jsonb,
  error text,
  expires_at timestamptz,
  created_at timestamptz not null default now()
);
alter table plane_cell_ops add column if not exists upgrade_request_id text;
create unique index if not exists plane_cell_upgrade_request_unique
  on plane_cell_ops (cell_id, upgrade_request_id) where upgrade_request_id is not null;
create index if not exists plane_cell_ops_status_created on plane_cell_ops (status, created_at);
create index if not exists plane_cell_ops_cell on plane_cell_ops (cell_id, id);

-- Earliest delivery time for a retried op. `expires_at` is normally a
-- dispatch/redelivery deadline (an op past it is no longer offered), so a
-- requeue that must back off needs its own gate; NULL means deliverable
-- as soon as it is PENDING. A delivered confirmed Durable Object pre-deploy
-- restore is the documented exception: it remains redeliverable after the
-- dispatch deadline so the controller can replay a journaled terminal
-- outcome (or answer EXPIRED) without re-driving the restore.
alter table plane_cell_ops add column if not exists not_before timestamptz;

-- Cell pull delivery tracking: `delivered_at` is the first time the plane
-- offered the op to its cell, `last_delivered_at` the most recent offer.
-- A PENDING op with `delivered_at` set is a re-check (the cell started it
-- and has not acked: running in the background, deferred, spawned, or its
-- ack POST failed); a NULL one is a first claim. The cell-ops pull keeps
-- the two buckets separate so a page of deferred ops cannot starve new
-- work. Both stay NULL for ops never offered (including rows predating
-- these columns, which read as first claims on their next pull).
alter table plane_cell_ops add column if not exists delivered_at timestamptz;
alter table plane_cell_ops add column if not exists last_delivered_at timestamptz;
create index if not exists plane_cell_ops_pending_seq
  on plane_cell_ops (cell_id, seq) where status='PENDING';
-- Re-check scans: oldest-offered first (rotation), and by seq so a group's
-- earliest waiting ops reach the candidate set even behind a large backlog
-- of never-offered ops. `last_delivered_at` is stamped together with
-- `delivered_at`, so it is never NULL inside these partial indexes.
create index if not exists plane_cell_ops_pending_redelivery
  on plane_cell_ops (cell_id, last_delivered_at, seq)
  where status='PENDING' and delivered_at is not null;
create index if not exists plane_cell_ops_pending_redelivery_seq
  on plane_cell_ops (cell_id, seq)
  where status='PENDING' and delivered_at is not null;
-- Per-resource ordering checks look up the latest eligible pending
-- predecessor inside one worker/resource ordering group. NULL and empty
-- worker ids are the same ordering scope in the selector, so the index uses
-- the same normalized key.
create index if not exists plane_cell_ops_pending_group_seq
  on plane_cell_ops (cell_id, coalesce(worker_id, ''), resource_key, seq)
  where status='PENDING';
-- Queue DROP ACK normalization looks for earlier queue activity on the same
-- resource (a send/pull/config that may have created storage). Keep that
-- bounded by the resource key instead of scanning the cell's whole op history.
create index if not exists plane_cell_ops_queue_state
  on plane_cell_ops (cell_id, resource_key, seq)
  where kind in ('QUEUE_SEND', 'QUEUE_PULL', 'QUEUE_ACK', 'QUEUE_HTTP_CONFIG', 'QUEUE_CONFIG');

-- Management-operation observability attribution and completion timing. These
-- columns are deliberately nullable: rows minted before this migration have no
-- trustworthy historical principal or completion timestamp.
alter table plane_cell_ops add column if not exists team_id text;
alter table plane_cell_ops add column if not exists submitter_kind text;
alter table plane_cell_ops add column if not exists submitter_id text;
alter table plane_cell_ops add column if not exists submitter_label text;
alter table plane_cell_ops add column if not exists finished_at timestamptz;
create index if not exists plane_cell_ops_observability
  on plane_cell_ops (created_at desc, id desc);
create index if not exists plane_cell_ops_team_created
  on plane_cell_ops (team_id, created_at desc, id desc) where team_id is not null;

-- Browser Run quick-action output bytes live outside result jsonb. Metadata
-- is op-scoped and cascades with the op row; the byte object lifecycle is the
-- artifact store's prune scan, keyed by (cell, op, sha256).
create table if not exists plane_browser_run_artifacts (
  op_id text primary key references plane_cell_ops(id) on delete cascade,
  cell_id text not null,
  worker_id text not null,
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  bytes bigint not null check (bytes >= 0),
  content_type text not null,
  created_at timestamptz not null default now()
);
create index if not exists plane_browser_run_artifacts_cell
  on plane_browser_run_artifacts (cell_id, created_at);

create table if not exists plane_d1_databases (
  database_id text primary key,
  team_id text not null,
  cluster_id text not null,
  name text not null,
  created_at timestamptz not null default now(),
  unique (team_id, cluster_id, name)
);
-- D1 failover: live writer state hydrated into the signed desired binding.
alter table plane_d1_databases
  add column if not exists writer_epoch integer not null default 1;
alter table plane_d1_databases
  add column if not exists writer_addr text;
alter table plane_d1_databases
  add column if not exists writer_lsn bigint;
alter table plane_d1_databases
  add column if not exists writer_updated_at timestamptz;
alter table plane_d1_databases
  add column if not exists query_insights boolean not null default false;

-- D1 Query Insights. Normalized shape text is literal-free but schema-
-- revealing, so rows exist only for databases whose operator explicitly
-- enabled query_insights. Shape text is stored once per database/hash;
-- minute buckets are idempotently upserted by their runtime bucket start.
create table if not exists plane_d1_query_shapes (
  database_id text not null references plane_d1_databases(database_id) on delete cascade,
  query_hash text not null,
  shape text not null,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  primary key (database_id, query_hash)
);
create table if not exists plane_d1_query_shape_buckets (
  cell_id text not null,
  database_id text not null references plane_d1_databases(database_id) on delete cascade,
  query_hash text not null,
  source text not null,
  bucket_start_ms bigint not null,
  count bigint not null,
  errors bigint not null,
  rows_read bigint not null,
  rows_written bigint not null,
  total_seconds double precision not null,
  max_seconds double precision not null,
  last_seen_ms bigint not null,
  latency_buckets jsonb not null,
  complete boolean not null,
  dropped_shapes bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (cell_id, database_id, query_hash, source, bucket_start_ms)
);
create index if not exists plane_d1_query_shape_buckets_lookup
  on plane_d1_query_shape_buckets (cell_id, database_id, bucket_start_ms);

-- Latest cell-reported DO alarm index snapshot (console visibility).
create table if not exists plane_cell_alarm_snapshots (
  cell_id text primary key,
  updated_at timestamptz not null default now(),
  payload jsonb not null
);

create table if not exists plane_r2_buckets (
  bucket_name text primary key,
  bucket_id text not null unique,
  team_id text not null,
  cluster_id text not null,
  created_at timestamptz not null default now()
);
-- Cell-scoped catalog reads and team-scoped cleanup both need to find buckets
-- without scanning every cell's rows.
create index if not exists plane_r2_buckets_cluster_team
  on plane_r2_buckets(cluster_id, team_id);
create index if not exists plane_r2_buckets_team
  on plane_r2_buckets(team_id);

create table if not exists plane_kv_namespaces (
  namespace_id text primary key,
  physical_id text not null unique,
  team_id text not null,
  cluster_id text not null,
  title text not null,
  created_at timestamptz not null default now(),
  unique (team_id, cluster_id, title)
);

-- Older Workers and cell ops addressed separate keyspaces. Preserve them on upgrade.
alter table plane_kv_namespaces add column if not exists shared_storage boolean not null default false;
-- Keep legacy name-based R2 bindings in their original object prefix.
alter table plane_r2_buckets add column if not exists shared_storage boolean not null default false;
alter table plane_versions add column if not exists r2_binding_routes jsonb not null default '{}';
-- S3-compatible R2 endpoint credentials. Secrets are sealed with the plane
-- secrets cipher and bound to (table, id, column); bucket_id pins a token to
-- the physical bucket so deleting and recreating the same name cannot revive
-- an old credential.
create table if not exists plane_r2_s3_tokens (
  id text primary key,
  team_id text not null references plane_teams(team_id) on delete cascade,
  label text not null,
  access_key_id text not null unique,
  secret_enc text not null,
  bucket_id text references plane_r2_buckets(bucket_id) on delete cascade,
  created_by text,
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz
);
create index if not exists plane_r2_s3_tokens_team
  on plane_r2_s3_tokens(team_id, created_at desc, id desc);
create table if not exists plane_retired_r2_buckets (
  bucket_id text primary key,
  bucket_name text not null,
  cluster_id text not null,
  team_id text not null references plane_teams(team_id) on delete cascade
);
create index if not exists plane_retired_r2_name on plane_retired_r2_buckets(team_id, cluster_id, bucket_name);

-- Distinguish retired catalog references from standalone Worker namespace IDs.
create table if not exists plane_retired_kv_namespaces (
  namespace_id text primary key,
  cluster_id text not null,
  team_id text not null references plane_teams(team_id) on delete cascade
);

create table if not exists plane_queues (
  queue_id text primary key,
  team_id text not null,
  cluster_id text not null,
  name text not null,
  delivery_delay_seconds integer check (delivery_delay_seconds between 0 and 86400),
  created_at timestamptz not null default now(),
  unique (team_id, cluster_id, name)
);

create table if not exists plane_k2_streams (
  stream_id text primary key,
  team_id text not null,
  cluster_id text not null,
  name text not null,
  created_at timestamptz not null default now(),
  unique (team_id, cluster_id, name)
);

create table if not exists plane_do_classes (
  worker_id text not null references plane_workers(id) on delete cascade,
  class_name text not null,
  unique_key text not null,
  enable_sql boolean not null default true,
  transfer_from_worker_id text,
  created_at timestamptz not null default now(),
  primary key (worker_id, class_name)
);
create unique index if not exists plane_do_classes_unique_key
  on plane_do_classes (unique_key);

create table if not exists plane_do_migrations (
  id bigserial primary key,
  cell_id text not null,
  worker_id text not null references plane_workers(id) on delete cascade,
  source_worker_ids text[] not null,
  revision bigint not null,
  changes jsonb not null,
  created_at timestamptz not null default now()
);
create index if not exists plane_do_migrations_worker on plane_do_migrations (worker_id, id desc);
create index if not exists plane_do_migrations_sources on plane_do_migrations using gin (source_worker_ids);

create table if not exists plane_do_tombstones (
  id text primary key,
  cell_id text not null,
  tenant_id text not null,
  worker_id text,
  class_key text,
  revision bigint not null,
  created_by_id text not null,
  created_at timestamptz not null default now()
);
create index if not exists plane_do_tombstones_cell_created
  on plane_do_tombstones (cell_id, created_at);

create table if not exists plane_workflows (
  workflow_id text primary key,
  worker_id text not null references plane_workers(id) on delete cascade,
  team_id text not null,
  cluster_id text not null,
  name text not null,
  class_name text not null,
  binding text,
  unique_key text,
  limits_steps integer,
  service_worker_id text,
  success_retention_ms bigint,
  error_retention_ms bigint,
  concurrency_limit integer,
  admission_mode text,
  queue_depth_limit integer,
  created_at timestamptz not null default now(),
  unique (worker_id, name)
);
alter table plane_workflows add column if not exists config_etag uuid not null default gen_random_uuid();
-- Upgrade rows created before workflow declarations were wired. Nullable
-- columns keep old rows readable; cellView ignores incomplete declarations.
alter table plane_workflows add column if not exists binding text;
alter table plane_workflows add column if not exists unique_key text;
alter table plane_workflows add column if not exists limits_steps integer;
alter table plane_workflows add column if not exists service_worker_id text;
alter table plane_workflows add column if not exists success_retention_ms bigint;
alter table plane_workflows add column if not exists error_retention_ms bigint;
alter table plane_workflows add column if not exists concurrency_limit integer;
alter table plane_workflows add column if not exists admission_mode text;
alter table plane_workflows add column if not exists queue_depth_limit integer;
create unique index if not exists plane_workflows_worker_binding
  on plane_workflows (worker_id, binding) where binding is not null;
create unique index if not exists plane_workflows_target_name
  on plane_workflows (coalesce(service_worker_id, worker_id), name);

-- Direct cross-Worker references. Version-scoped bindings follow the
-- selected version pointer; workflow declarations have their own lifetime.
create or replace view plane_worker_dependencies as
  select w.cluster_id as cell_id,w.team_id,w.id as source_id,
         case when b->>'type'='SERVICE' then b->>'resourceId'
              else regexp_replace(b->>'resourceId', ':[^:]+$', '') end as target_id,
         b->>'type' as kind,b->>'name' as binding,
         case when b->>'type'='SERVICE' then b->>'entrypoint' else split_part(b->>'resourceId',':',3) end as entrypoint,
         v.version_id
    from plane_workers w join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
    cross join lateral jsonb_array_elements(case when jsonb_typeof(v.row->'bindings')='array'
      then v.row->'bindings' else '[]'::jsonb end) b
    where b->>'type' in ('SERVICE','DO')
  union all
  select f.cluster_id,f.team_id,f.worker_id,f.service_worker_id,'WORKFLOW',coalesce(f.binding,f.name),f.class_name,null
    from plane_workflows f where f.service_worker_id is not null;

create table if not exists plane_logs (
  id bigserial primary key,
  cell_id text not null,
  pod_id text,
  boot_id text not null default '',
  worker_id text not null,
  seq bigint not null,
  ts_ms bigint not null,
  level text not null default 'info',
  kind text not null default '',
  message text not null default '',
  outcome text,
  status integer,
  code text,
  truncated boolean not null default false,
  created_at timestamptz not null default now(),
  unique (cell_id, worker_id, boot_id, seq)
);
create index if not exists plane_logs_cell_ts on plane_logs (cell_id, ts_ms desc);
create index if not exists plane_logs_worker_ts_id on plane_logs (cell_id, worker_id, ts_ms desc, id desc);
create index if not exists plane_logs_worker_id on plane_logs (cell_id, worker_id, id);
create index if not exists plane_logs_created on plane_logs (created_at);

-- Durable retry record for worker log purges after a worker or preview
-- deletion commits. Worker ids are deterministic (`team:name`), so the SQL
-- and SQLite log rows must disappear before a same-named worker can be
-- recreated. The worker row is already gone when this row is written; there
-- is deliberately no foreign key. Retention retries both stores and removes
-- the row only after every store succeeds, so a crash or transient failure
-- leaves a replayable idempotent delete instead of silently losing it.
-- created_at is the latest deletion: when the worker was recreated meanwhile,
-- a retry removes only rows logged up to that instant.
create table if not exists plane_worker_log_deletions (
  cell_id text not null,
  worker_id text not null,
  created_at timestamptz not null default now(),
  primary key (cell_id, worker_id)
);

-- Batched worker-log export configuration. The destination JSON is one
-- cipher-sealed value (`enc:v2:`); it contains either the HTTPS webhook URL
-- plus signing secret or the S3-compatible endpoint, bucket and credential
-- pair. The cursor columns name the last acknowledged logstore row for
-- operator observability; authoritative completion state is the per-day
-- ingestion-order watermark below because a late-ingested row can belong to
-- an older UTC day file. Delivery is at-least-once: watermarks move only after a
-- destination accepts the batch, while the retained logstore itself is the
-- bounded outage spool.
create table if not exists plane_log_exports (
  export_id text primary key check (export_id ~ '^[a-z0-9]{26}$'),
  team_id text not null references plane_teams(team_id) on delete cascade,
  worker_id text references plane_workers(id) on delete cascade,
  name text not null,
  enabled boolean not null default true,
  destination_kind text not null check (destination_kind in ('webhook','s3')),
  destination_sealed text not null,
  batch_interval_ms integer not null
    check (batch_interval_ms between 5000 and 3600000),
  batch_size integer not null check (batch_size between 1 and 500),
  format text not null default 'ndjson' check (format = 'ndjson'),
  start_ts_ms bigint not null check (start_ts_ms >= 0),
  cursor text,
  cursor_ts_ms bigint check (cursor_ts_ms >= 0),
  next_attempt_at timestamptz not null default now(),
  lease_owner text,
  lease_expires_at timestamptz,
  consecutive_failures integer not null default 0 check (consecutive_failures >= 0),
  last_error text,
  last_error_at timestamptz,
  last_success_at timestamptz,
  last_delivery_id text,
  last_batch_records integer check (last_batch_records >= 0),
  last_batch_bytes integer check (last_batch_bytes >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((lease_owner is null) = (lease_expires_at is null))
);
create index if not exists plane_log_exports_team
  on plane_log_exports(team_id, created_at, export_id);
create index if not exists plane_log_exports_due
  on plane_log_exports(next_attempt_at) where enabled;
create index if not exists plane_log_exports_lease
  on plane_log_exports(lease_expires_at) where lease_expires_at is not null;

-- Insertion-order high-watermarks for batched log export. Log rows are
-- partitioned by event UTC day but appended in ingestion order inside each
-- file; one watermark per retained day is therefore what makes export
-- complete even when a row is ingested late into an older day. The random
-- generation identifies the file incarnation: deleting and recreating a day
-- file resets its SQLite ingestion sequence, and stale progress from the old
-- incarnation must never hide rows in the new one. Rows are updated only
-- after destination acknowledgement, so a crash or uncertain response
-- replays the batch (at-least-once) instead of dropping it.
create table if not exists plane_log_export_cursors (
  export_id text not null references plane_log_exports(export_id) on delete cascade,
  day text not null check (day ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  order_id bigint not null check (order_id >= 0),
  generation text not null,
  updated_at timestamptz not null default now(),
  primary key (export_id, day)
);

create table if not exists plane_d1_ops (
  id text primary key,
  seq bigserial unique,
  cell_id text not null,
  database_id text not null,
  kind text not null,
  payload jsonb not null,
  status text not null default 'PENDING',
  result jsonb,
  error text,
  expires_at timestamptz,
  -- Owning D1 takeover attempt chain. Internal evidence only; never sent on
  -- the cell wire. Retention uses it to keep every attempt/result while the
  -- takeover is still reconciling.
  takeover_id text,
  created_at timestamptz not null default now()
);
create index if not exists plane_d1_ops_status_created on plane_d1_ops (status, created_at);
create index if not exists plane_d1_ops_cell on plane_d1_ops (cell_id, id);
-- First-offer stamp for the cell pull below, mirroring plane_cell_ops: an
-- expired PENDING op that was never offered can never be acked, so the job
-- sweeper expires it instead of leaving it PENDING until retention reaps
-- the row. Delivered ops keep the late-ack grace path.
alter table plane_d1_ops add column if not exists delivered_at timestamptz;
-- Signed D1 session bookmark reported by the cell for a DONE EXECUTE op.
-- Opaque to the plane; returned to clients so they can pin later reads.
alter table plane_d1_ops add column if not exists bookmark text;
create index if not exists plane_d1_ops_pending_undelivered
  on plane_d1_ops (expires_at) where status='PENDING' and delivered_at is null;
create index if not exists plane_cell_ops_pending_undelivered
  on plane_cell_ops (expires_at) where status='PENDING' and delivered_at is null;

-- Same observability provenance as plane_cell_ops. D1 uses its own legacy op
-- channel, but the management activity view must treat both channels alike.
alter table plane_d1_ops add column if not exists team_id text;
alter table plane_d1_ops add column if not exists submitter_kind text;
alter table plane_d1_ops add column if not exists submitter_id text;
alter table plane_d1_ops add column if not exists submitter_label text;
alter table plane_d1_ops add column if not exists finished_at timestamptz;
create index if not exists plane_d1_ops_observability
  on plane_d1_ops (created_at desc, id desc);
create index if not exists plane_d1_ops_team_created
  on plane_d1_ops (team_id, created_at desc, id desc) where team_id is not null;

-- D1 database takeover off a LOST cell (#2468). One durable row per takeover;
-- op_id points at the current TAKEOVER consultation op on the target cell.
-- The database moves to the target cell only after a well-formed DONE ack
-- commits its epoch/lsn CAS and the target publication in the same transaction.
create table if not exists plane_d1_takeovers (
  takeover_id text primary key,
  database_id text not null references plane_d1_databases(database_id) on delete cascade,
  -- Destination-name reservation snapshot. A rename of the source database is
  -- refused while a takeover is active and this name keeps competing create,
  -- rename and takeover requests on the target cell serialized.
  database_name text not null constraint plane_d1_takeovers_database_name_check
    check (database_name ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  team_id text not null,
  source_cell_id text not null,
  target_cell_id text not null,
  op_id text not null unique,
  -- Which consultation attempt op_id currently is. The first TAKEOVER op is
  -- 1; every retry the plane mints after an unknown writer outcome increments
  -- it. The count stays durable even if an old op row is missing.
  op_attempt integer not null default 1 check (op_attempt >= 1),
  caller_key text not null check (length(caller_key) between 1 and 255),
  state text not null default 'PENDING'
    check (state in ('PENDING','RUNNING','DONE','FAILED')),
  expected_epoch integer not null check (expected_epoch >= 1),
  writer_addr text check (writer_addr is null or length(writer_addr) between 1 and 256),
  epoch integer check (epoch is null or epoch >= 1),
  lsn bigint check (lsn is null or lsn >= 0),
  reason text check (reason is null or length(reason) between 1 and 512),
  error_code text check (error_code is null or error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  error_message text check (error_message is null or length(error_message) <= 1024),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (source_cell_id <> target_cell_id)
);
-- Existing installations predate the stored destination name. Backfill from
-- the owning database before enforcing the column; the source catalog row is
-- still present until a takeover completes.
alter table plane_d1_takeovers add column if not exists database_name text;
update plane_d1_takeovers t
   set database_name = d.name
  from plane_d1_databases d
 where d.database_id = t.database_id and t.database_name is null;
alter table plane_d1_takeovers alter column database_name set not null;
alter table plane_d1_takeovers drop constraint if exists plane_d1_takeovers_database_name_check;
alter table plane_d1_takeovers
  add constraint plane_d1_takeovers_database_name_check
  check (database_name ~ '^[a-z0-9][a-z0-9-]{0,62}$');
create unique index if not exists plane_d1_takeovers_caller_key
  on plane_d1_takeovers(database_id, caller_key);
create unique index if not exists plane_d1_takeovers_one_active
  on plane_d1_takeovers(database_id)
  where state in ('PENDING','RUNNING');
-- One active takeover reserves the destination (team, target cell, name).
-- Pre-fix installations could already hold two active takeovers for one
-- destination name; keep the earliest reservation and terminalize the rest
-- (and their undelivered ops) so creating the unique index cannot fail an
-- upgrade.
with ranked_takeovers as (
  select takeover_id, op_id,
         row_number() over (
           partition by team_id, target_cell_id, database_name
           order by created_at, takeover_id
         ) as rn
    from plane_d1_takeovers
   where state in ('PENDING','RUNNING')
),
superseded as (
  select takeover_id, op_id from ranked_takeovers where rn > 1
)
update plane_d1_ops o
   set status='FAILED',
       error=coalesce(o.error, 'D1_TAKEOVER_NAME_CONFLICT: superseded destination reservation'),
       finished_at=coalesce(o.finished_at, clock_timestamp())
  from superseded s
 where o.id=s.op_id and o.status='PENDING';
with ranked_takeovers as (
  select takeover_id,
         row_number() over (
           partition by team_id, target_cell_id, database_name
           order by created_at, takeover_id
         ) as rn
    from plane_d1_takeovers
   where state in ('PENDING','RUNNING')
)
update plane_d1_takeovers t
   set state='FAILED',
       error_code='D1_TAKEOVER_NAME_CONFLICT',
       error_message='superseded destination reservation during upgrade',
       updated_at=now()
  from ranked_takeovers r
 where t.takeover_id=r.takeover_id and r.rn > 1;
create unique index if not exists plane_d1_takeovers_target_name
  on plane_d1_takeovers(team_id, target_cell_id, database_name)
  where state in ('PENDING','RUNNING');
create index if not exists plane_d1_takeovers_state
  on plane_d1_takeovers(state, updated_at)
  where state in ('PENDING','RUNNING');
create index if not exists plane_d1_takeovers_target_active
  on plane_d1_takeovers(target_cell_id)
  where state in ('PENDING','RUNNING');

-- Upgrade shape for installs that already had takeover rows: the operations
-- table gains its chain/evidence owner and the takeover row gains the durable
-- attempt counter. Then tag the op each existing takeover currently points
-- at. Retry ops insert this ownership directly.
alter table plane_d1_ops add column if not exists takeover_id text;
alter table plane_d1_takeovers
  add column if not exists op_attempt integer not null default 1 check (op_attempt >= 1);
update plane_d1_ops o
   set takeover_id=t.takeover_id
  from plane_d1_takeovers t
 where t.op_id=o.id and o.takeover_id is null;
create index if not exists plane_d1_ops_takeover
  on plane_d1_ops (takeover_id) where takeover_id is not null;

create table if not exists plane_d1_migrations (
  id text primary key,
  cell_id text not null,
  database_id text not null references plane_d1_databases(database_id) on delete cascade,
  name text not null,
  op_id text,
  applied_at timestamptz not null default now(),
  unique (database_id, name)
);
create index if not exists plane_d1_migrations_database_applied
  on plane_d1_migrations (database_id, applied_at);

-- Upgrade backfill: planes that executed migrations before the ledger existed
-- already have terminal MIGRATIONS_APPLY ops. Import their reported applied
-- names once so a post-upgrade retry does not re-run committed schema changes.
-- Use exactly the live ACK rule: migration execution stops at the first
-- failure, so only the contiguous successful prefix of the migrations declared
-- by the request is ledgered. Reports of undeclared or later names are not
-- proof of execution. Deleted databases are excluded here too: their ledger
-- rows cascade away with the catalog row and must never be resurrected.
with migration_ops as (
  select o.id, o.cell_id, o.database_id, o.payload, o.result
    from plane_d1_ops o
    join plane_d1_databases db
      on db.database_id=o.database_id and db.cluster_id=o.cell_id
   where o.kind='MIGRATIONS_APPLY'
     and o.status in ('DONE','FAILED')
     and jsonb_typeof(o.result->'applied')='array'
     and jsonb_array_length(o.result->'applied') <= 512
     and not exists (
       select 1
         from jsonb_array_elements(o.result->'applied') as applied_entry(value)
        where jsonb_typeof(applied_entry.value) <> 'string'
     )
),
declared as (
  select o.id as op_id, o.cell_id, o.database_id,
         migration_entry.ordinality,
         migration_entry.value->>'name' as name
    from migration_ops o
   cross join lateral jsonb_array_elements(
     case when jsonb_typeof(o.payload->'migrations')='array'
       then o.payload->'migrations' else '[]'::jsonb end
   ) with ordinality as migration_entry(value, ordinality)
   where jsonb_typeof(migration_entry.value)='object'
     and jsonb_typeof(migration_entry.value->'name')='string'
),
applied as (
  select distinct o.id as op_id, applied_entry.name
    from migration_ops o
   cross join lateral jsonb_array_elements_text(o.result->'applied') as applied_entry(name)
),
first_gap as (
  select d.op_id, min(d.ordinality) as ordinality
    from declared d
   where not exists (
     select 1 from applied a
      where a.op_id=d.op_id and a.name=d.name
   )
   group by d.op_id
)
insert into plane_d1_migrations (id, cell_id, database_id, name, op_id)
select 'backfill:' || md5(d.op_id || ':' || d.name), d.cell_id, d.database_id, d.name, d.op_id
from declared d
join applied a on a.op_id=d.op_id and a.name=d.name
left join first_gap gap on gap.op_id=d.op_id
where gap.ordinality is null or d.ordinality < gap.ordinality
on conflict (database_id, name) do nothing;

create table if not exists plane_cell_metrics (
  id bigserial primary key,
  cell_id text not null,
  sampled_at timestamptz not null,
  window_ms bigint not null default 0,
  payload jsonb not null,
  created_at timestamptz not null default now()
);
create index if not exists plane_cell_metrics_cell_sampled on plane_cell_metrics (cell_id, sampled_at desc);
-- A retried push must not double-count a window: (cell, sampledAt) is the
-- report's identity (the runtime ticks far slower than 1 ms).
create unique index if not exists plane_cell_metrics_cell_sampled_unique
  on plane_cell_metrics (cell_id, sampled_at);
create index if not exists plane_cell_metrics_created on plane_cell_metrics (created_at);

-- Keep the tenant CPU deltas needed for monthly accounting when the raw pod
-- reports expire. A replay after raw retention has the same cell/sample key.
create table if not exists plane_team_cpu_usage (
  team_id text not null references plane_teams(team_id) on delete cascade,
  sampled_at timestamptz not null,
  cell_id text not null,
  cpu_ms numeric not null,
  primary key(team_id,sampled_at,cell_id)
);
create index if not exists plane_cell_metrics_usage_time on plane_cell_metrics(sampled_at);

-- Built-in metric alert state (firing/resolved), so a restart neither forgets
-- nor re-notifies. Metric samples themselves live in the sqlite store.
create table if not exists plane_metric_alerts (
  rule text not null,
  subject text not null,
  team_id text,
  state text not null check (state in ('firing','resolved')),
  started_at timestamptz not null,
  resolved_at timestamptz,
  last_notified_at timestamptz,
  detail jsonb not null default '{}',
  primary key (rule, subject)
);

-- User-defined alert rules (team-scoped or platform-global when team_id is
-- null). Firing/resolved state lives in plane_metric_alerts under
-- rule = 'user:<rule_id>' so rule deletion/disabling resolves through the
-- same candidate-diffs logic as the built-in rules.
create table if not exists plane_alert_rules (
  rule_id text primary key,
  team_id text references plane_teams(team_id) on delete cascade,
  name text not null,
  bucket text not null check (bucket in ('host','cell','container','worker','tenant','resource')),
  metric text not null,
  denominator_metric text,
  match jsonb not null default '{}',
  group_by jsonb not null default '[]',
  comparison text not null check (comparison in ('gt','lt')),
  threshold double precision not null,
  for_ms bigint not null,
  rate boolean not null default false,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists plane_alert_rules_team on plane_alert_rules(team_id);
create or replace function plane_usage_report_cpu(report jsonb)
returns table(team_id text, cpu_ms numeric)
language sql immutable parallel safe as $$
  select t->>'tenantId',sum((t->>'cpuSeconds')::numeric)*1000
  from jsonb_array_elements(report->'pods') p
  cross join lateral jsonb_array_elements(p->'tenants') t
  where jsonb_typeof(t->'cpuSeconds')='number' and t->>'tenantId' is not null
  group by 1
$$;

-- M-add: cell meter batches (per-worker usage windows). Dedupe on the
-- sender's identity tuple: retried pushes after uncertain outcomes must not
-- double-count a window.
create table if not exists plane_meter_batches (
  id bigserial primary key,
  cell_id text not null,
  pod_id text not null,
  boot_id text not null,
  seq bigint not null,
  window_start timestamptz not null,
  window_end timestamptz not null,
  payload jsonb not null,
  created_at timestamptz not null default now()
);
create unique index if not exists plane_meter_batches_dedupe
  on plane_meter_batches (cell_id, pod_id, boot_id, seq);
create index if not exists plane_meter_batches_cell_window on plane_meter_batches (cell_id, window_start);
create index if not exists plane_meter_batches_usage_time on plane_meter_batches(window_start);
create index if not exists plane_meter_batches_cell_created on plane_meter_batches (cell_id, created_at desc);

-- Minute rollups maintained at ingest from plane_meter_batches. Quota
-- checks and the team/cell usage endpoints used to expand every batch's
-- payload jsonb in the requested window, for every team on every read; the
-- cost grew with cells, pods, teams and days elapsed in the month. Now an
-- after-insert statement trigger folds each accepted batch into narrow
-- per-(minute, cell, worker) counters exactly once (rows skipped by the
-- batches dedupe unique index never reach the trigger's transition table,
-- so a retried push cannot double-count), and the readers sum rollup rows
-- keyed by team or by cell instead. Window bounds are applied to the
-- minute bucket a batch window starts in, so a bound falling inside a
-- minute may include that whole minute (at most 59s of drift at an edge);
-- bounds at or after the current minute are unaffected. The raw batches
-- stay unpruned here (retention is handled separately) and the counters
-- do not depend on them once rolled up.
create table if not exists plane_meter_usage_rollups (
  bucket_start timestamptz not null,
  cell_id text not null,
  worker_id text not null,
  team_id text,
  requests numeric not null default 0,
  errors numeric not null default 0,
  request_bytes numeric not null default 0,
  response_bytes numeric not null default 0,
  cron_invocations numeric not null default 0,
  subrequests jsonb not null default '{}'::jsonb,
  cpu_ms numeric check (cpu_ms >= 0),
  cold_starts numeric check (cold_starts >= 0),
  entries bigint not null default 0,
  first_window_start timestamptz not null,
  last_window_start timestamptz not null,
  primary key (bucket_start, cell_id, worker_id)
);
alter table plane_meter_usage_rollups add column if not exists cpu_ms numeric check (cpu_ms >= 0);
alter table plane_meter_usage_rollups add column if not exists cold_starts numeric check (cold_starts >= 0);
create index if not exists plane_meter_usage_rollups_team_window
  on plane_meter_usage_rollups (team_id, bucket_start, worker_id) where team_id is not null;
create index if not exists plane_meter_usage_rollups_cell_worker_window
  on plane_meter_usage_rollups (cell_id, worker_id, bucket_start);

-- Per-cell batch counts and window extents, so the cell usage endpoint does
-- not have to scan plane_meter_batches rows for its batches/entries header
-- (entries are counted on the worker rollups above).
create table if not exists plane_meter_batch_rollups (
  bucket_start timestamptz not null,
  cell_id text not null,
  batches bigint not null default 0,
  first_window_start timestamptz not null,
  last_window_end timestamptz not null,
  primary key (bucket_start, cell_id)
);

-- Rows already in plane_meter_batches when the rollups were introduced are
-- backfilled exactly once; the marker row is the guard, so re-applying this
-- schema on every boot never folds them in again.
create table if not exists plane_meter_rollup_backfill (
  applied_at timestamptz not null default now()
);

-- Fold the given batches (all of them when p_batch_ids is null, which only
-- the one-time backfill passes) into both rollup tables. The upserts are
-- ordered by key so concurrent ingests lock rollup rows in the same order.
create or replace function plane_meter_rollup_apply(p_batch_ids bigint[])
returns void language plpgsql as $$
begin
  insert into plane_meter_batch_rollups (bucket_start, cell_id, batches, first_window_start, last_window_end)
  select date_trunc('minute', b.window_start at time zone 'UTC') at time zone 'UTC',
         b.cell_id, count(*), min(b.window_start), max(b.window_end)
    from plane_meter_batches b
   where p_batch_ids is null or b.id = any (p_batch_ids)
   group by 1, 2
   order by 1, 2
  on conflict (bucket_start, cell_id) do update set
    batches = plane_meter_batch_rollups.batches + excluded.batches,
    first_window_start = least(plane_meter_batch_rollups.first_window_start, excluded.first_window_start),
    last_window_end = greatest(plane_meter_batch_rollups.last_window_end, excluded.last_window_end);

  insert into plane_meter_usage_rollups
    (bucket_start, cell_id, worker_id, team_id, requests, errors, request_bytes,
     response_bytes, cron_invocations, subrequests, cpu_ms, cold_starts, entries,
     first_window_start, last_window_start)
  with entries as (
    select date_trunc('minute', b.window_start at time zone 'UTC') at time zone 'UTC' as bucket_start,
           b.cell_id,
           e->>'workerId' as worker_id,
           case when strpos(e->>'workerId', ':') > 1
             then split_part(e->>'workerId', ':', 1) end as team_id,
           b.window_start,
           e
      from plane_meter_batches b
      cross join lateral jsonb_array_elements(
        case when jsonb_typeof(b.payload->'entries') = 'array'
          then b.payload->'entries' else '[]'::jsonb end) e
     where (p_batch_ids is null or b.id = any (p_batch_ids))
       and jsonb_typeof(e->'workerId') = 'string' and e->>'workerId' <> ''
  ), totals as (
    select bucket_start, cell_id, worker_id, min(team_id) as team_id,
           sum(coalesce((e->>'requests')::numeric, 0)) as requests,
           sum(coalesce((e->>'errors')::numeric, 0)) as errors,
           sum(coalesce((e->>'requestBytes')::numeric, 0)) as request_bytes,
           sum(coalesce((e->>'responseBytes')::numeric, 0)) as response_bytes,
           sum(coalesce((e->>'cronInvocations')::numeric, 0)) as crons,
           case when count(*) filter (where jsonb_typeof(e->'cpuMs') = 'number') > 0
             then sum(case when jsonb_typeof(e->'cpuMs') = 'number'
               then (e->>'cpuMs')::numeric else 0 end) end as cpu_ms,
           case when count(*) filter (where jsonb_typeof(e->'coldStarts') = 'number') > 0
             then sum(case when jsonb_typeof(e->'coldStarts') = 'number'
               then (e->>'coldStarts')::numeric else 0 end) end as cold_starts,
           count(*) as entries,
           min(window_start) as first_window_start,
           max(window_start) as last_window_start
      from entries group by 1, 2, 3
  ), kinds as (
    select en.bucket_start, en.cell_id, en.worker_id, s.k, sum(s.v::numeric) as total
      from entries en
      cross join lateral jsonb_each_text(
        case when jsonb_typeof(en.e->'subrequests') = 'object'
          then en.e->'subrequests' else '{}'::jsonb end) s(k, v)
     group by 1, 2, 3, 4
  ), kind_maps as (
    select bucket_start, cell_id, worker_id, jsonb_object_agg(k, total) as subrequests
      from kinds group by 1, 2, 3
  )
  select t.bucket_start, t.cell_id, t.worker_id, t.team_id, t.requests, t.errors,
         t.request_bytes, t.response_bytes, t.crons,
         coalesce(km.subrequests, '{}'::jsonb), t.cpu_ms, t.cold_starts, t.entries,
         t.first_window_start, t.last_window_start
    from totals t left join kind_maps km using (bucket_start, cell_id, worker_id)
   order by 1, 2, 3
  on conflict (bucket_start, cell_id, worker_id) do update set
    team_id = excluded.team_id,
    requests = plane_meter_usage_rollups.requests + excluded.requests,
    errors = plane_meter_usage_rollups.errors + excluded.errors,
    request_bytes = plane_meter_usage_rollups.request_bytes + excluded.request_bytes,
    response_bytes = plane_meter_usage_rollups.response_bytes + excluded.response_bytes,
    cron_invocations = plane_meter_usage_rollups.cron_invocations + excluded.cron_invocations,
    subrequests = coalesce((
      select jsonb_object_agg(k, to_jsonb(
        coalesce((plane_meter_usage_rollups.subrequests->>k)::numeric, 0)
        + coalesce((excluded.subrequests->>k)::numeric, 0)))
        from jsonb_object_keys(plane_meter_usage_rollups.subrequests || excluded.subrequests) as keys(k)),
      '{}'::jsonb),
    cpu_ms = case
      when plane_meter_usage_rollups.cpu_ms is null then excluded.cpu_ms
      when excluded.cpu_ms is null then plane_meter_usage_rollups.cpu_ms
      else plane_meter_usage_rollups.cpu_ms + excluded.cpu_ms
    end,
    cold_starts = case
      when plane_meter_usage_rollups.cold_starts is null then excluded.cold_starts
      when excluded.cold_starts is null then plane_meter_usage_rollups.cold_starts
      else plane_meter_usage_rollups.cold_starts + excluded.cold_starts
    end,
    entries = plane_meter_usage_rollups.entries + excluded.entries,
    first_window_start = least(plane_meter_usage_rollups.first_window_start, excluded.first_window_start),
    last_window_start = greatest(plane_meter_usage_rollups.last_window_start, excluded.last_window_start);
end
$$;

create or replace function plane_meter_batches_rollup_trigger() returns trigger
language plpgsql as $$
declare
  batch_ids bigint[];
begin
  select array_agg(id) into batch_ids from new_batches;
  if batch_ids is not null then
    perform plane_meter_rollup_apply(batch_ids);
  end if;
  return null;
end
$$;
-- Created only when missing: this schema is re-applied on every boot, and a
-- drop + create would take a lock on plane_meter_batches each time, stalling
-- meter ingest while the plane starts. The trigger function above is replaced
-- in place, so body changes still apply without touching the trigger.
do $$
begin
  if not exists (
    select 1 from pg_trigger
     where tgname = 'plane_meter_batches_rollup'
       and tgrelid = 'plane_meter_batches'::regclass
  ) then
    create trigger plane_meter_batches_rollup
      after insert on plane_meter_batches
      referencing new table as new_batches
      for each statement execute function plane_meter_batches_rollup_trigger();
  end if;
end $$;

do $$
begin
  if not exists (select 1 from plane_meter_rollup_backfill) then
    perform plane_meter_rollup_apply(null);
    insert into plane_meter_rollup_backfill default values;
  end if;
end $$;

-- Worker placement history: which cell owned a worker id, and when. Meter
-- ingest accepts a usage entry only when the reporting cell owned the worker
-- during the batch window, so a cell cannot claim another cell's worker and
-- late windows for a deleted or re-created worker still land in the cell
-- that actually ran it. Rows are written only by the plane_workers triggers
-- below (cells have no write path); history is append-only and outlives the
-- worker row so historical accounting keeps its owner.
create table if not exists plane_worker_placements (
  id bigserial primary key,
  worker_id text not null,
  cell_id text not null,
  placed_at timestamptz not null default now(),
  removed_at timestamptz,
  check (removed_at is null or removed_at >= placed_at)
);
create unique index if not exists plane_worker_placements_open
  on plane_worker_placements (worker_id) where removed_at is null;
create index if not exists plane_worker_placements_cell_worker
  on plane_worker_placements (cell_id, worker_id);
-- Tenant labels are validated against placement history on every cell report;
-- keep that lookup bounded as the append-only history grows.
create index if not exists plane_worker_placements_cell_team
  on plane_worker_placements (cell_id, split_part(worker_id, ':', 1));

-- Workers that predate the history table have an unknown start: their open
-- placement covers all past windows. A worker that already has history but no
-- open row is only covered from now on.
insert into plane_worker_placements (worker_id, cell_id, placed_at)
select w.id, w.cluster_id,
  case when exists (select 1 from plane_worker_placements p where p.worker_id = w.id)
    then now() else '-infinity'::timestamptz end
from plane_workers w
where not exists (
  select 1 from plane_worker_placements p where p.worker_id = w.id and p.removed_at is null
);

-- Every cell change must move the fencing generation forward, and the
-- generation must never regress once emitted. Writer paths increment it
-- explicitly inside their placement transaction; this trigger is the database
-- backstop for any future path that updates cluster_id without remembering
-- the generation (or accidentally moves it backwards). A larger explicit
-- value is preserved because only monotonic ordering matters.
create or replace function plane_workers_placement_generation_track() returns trigger
language plpgsql as $$
begin
  if new.cluster_id is distinct from old.cluster_id then
    if new.placement_generation <= old.placement_generation then
      new.placement_generation := old.placement_generation + 1;
    end if;
  elsif new.placement_generation < old.placement_generation then
    new.placement_generation := old.placement_generation;
  end if;
  return new;
end
$$;
drop trigger if exists plane_workers_placement_generation on plane_workers;
create trigger plane_workers_placement_generation
  before update of cluster_id, placement_generation on plane_workers
  for each row execute function plane_workers_placement_generation_track();

create or replace function plane_worker_placements_track() returns trigger
language plpgsql as $$
begin
  if tg_op in ('UPDATE', 'DELETE') then
    update plane_worker_placements set removed_at = now()
     where worker_id = old.id and cell_id = old.cluster_id and removed_at is null;
  end if;
  if tg_op in ('INSERT', 'UPDATE') then
    insert into plane_worker_placements (worker_id, cell_id, placed_at)
    values (new.id, new.cluster_id, now());
  end if;
  return null;
end
$$;
drop trigger if exists plane_workers_placement_insert on plane_workers;
create trigger plane_workers_placement_insert after insert on plane_workers
  for each row execute function plane_worker_placements_track();
drop trigger if exists plane_workers_placement_move on plane_workers;
create trigger plane_workers_placement_move after update of id, cluster_id on plane_workers
  for each row when (old.id is distinct from new.id or old.cluster_id is distinct from new.cluster_id)
  execute function plane_worker_placements_track();
drop trigger if exists plane_workers_placement_delete on plane_workers;
create trigger plane_workers_placement_delete after delete on plane_workers
  for each row execute function plane_worker_placements_track();

-- The only permitted change to a placement is closing an open one.
create or replace function plane_worker_placements_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'UPDATE' and old.removed_at is null and new.removed_at is not null
     and new.id = old.id and new.worker_id = old.worker_id and new.cell_id = old.cell_id
     and new.placed_at = old.placed_at then
    return new;
  end if;
  raise exception 'plane_worker_placements is append-only' using errcode = '42501';
end
$$;
drop trigger if exists plane_worker_placements_immutable on plane_worker_placements;
create trigger plane_worker_placements_immutable before update or delete on plane_worker_placements
  for each row execute function plane_worker_placements_guard();

-- Worker moves between cells. The move row is the make-before-break
-- ledger: while it is PENDING the target cell's desired projection includes
-- the worker (with cron triggers suppressed), and only after the target
-- acknowledges that revision as APPLIED does cutover change plane_workers
-- placement and the edge route index. The target re-publishes with cron
-- triggers enabled and the source drops the worker from desired state.
-- History rows survive the worker row like placement history.
create table if not exists plane_worker_moves (
  move_id text primary key,
  worker_id text not null,
  team_id text not null,
  worker_name text not null,
  source_cell_id text not null,
  target_cell_id text not null,
  state text not null default 'PENDING'
    check (state in ('PENDING','TARGET_APPLIED','DONE','FAILED')),
  reason text,
  idempotency_key text,
  target_publication_revision bigint,
  source_publication_revision bigint,
  actor_kind text,
  actor_id text,
  report jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz
);
create unique index if not exists plane_worker_moves_one_active
  on plane_worker_moves (worker_id) where state in ('PENDING','TARGET_APPLIED');
create unique index if not exists plane_worker_moves_worker_idempotency
  on plane_worker_moves (worker_id, idempotency_key) where idempotency_key is not null;
create index if not exists plane_worker_moves_active
  on plane_worker_moves (state, created_at) where state in ('PENDING','TARGET_APPLIED');
-- Set when a Durable Object failover run (below) started the move.
alter table plane_worker_moves add column if not exists do_failover_id text;

-- Durable Object worker failover off a LOST cell (#2444). One run starts an
-- ordinary worker move to the target cell (plane_worker_moves.do_failover_id).
-- Once the target cell has installed the Worker but cannot take its classes
-- over (a PARTIAL acknowledgement tied to the move publication and Worker),
-- the run fences every class in that signed publication on the target through
-- the placement store the two cells share (one DO_FAILOVER_FENCE cell op per
-- class, rows in plane_do_failover_fences). The run ends with the move.
create table if not exists plane_do_failovers (
  failover_id text primary key,
  worker_id text not null,
  team_id text not null,
  worker_name text not null,
  source_cell_id text not null,
  target_cell_id text not null,
  state text not null default 'MOVING'
    check (state in ('MOVING','FENCING','DONE','FAILED')),
  reason text,
  failed_class text,
  move_id text,
  idempotency_key text,
  actor_kind text,
  actor_id text,
  submitter_kind text,
  submitter_id text,
  submitter_label text,
  source_lost_generation bigint,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz
);
-- Installations that already have the table gain the generation identity
-- here. It is nullable for rows admitted before the column existed; new runs
-- always capture the source cell's current declaration generation.
alter table plane_do_failovers add column if not exists source_lost_generation bigint;
-- Rows already active when the identity was introduced predate monotonic
-- generation increments. Keep one only when the current loss declaration is
-- known to precede its admission; a cell readmitted before this upgrade may
-- have been declared lost again without any generation being recorded, so an
-- unprovable row stays NULL and fails closed instead of fencing a later loss.
update plane_do_failovers f
   set source_lost_generation=(
     select c.lost_generation from plane_cells c
      where c.cell_id=f.source_cell_id
        and c.status='LOST'
        and c.lost_declared_at is not null
        and c.lost_declared_at <= f.created_at
   )
 where f.source_lost_generation is null;
create unique index if not exists plane_do_failovers_one_active
  on plane_do_failovers (worker_id) where state in ('FENCING','MOVING');
create unique index if not exists plane_do_failovers_worker_idempotency
  on plane_do_failovers (worker_id, idempotency_key) where idempotency_key is not null;
create index if not exists plane_do_failovers_active
  on plane_do_failovers (state, created_at) where state in ('FENCING','MOVING');

create table if not exists plane_do_failover_fences (
  failover_id text not null references plane_do_failovers(failover_id) on delete cascade,
  class_name text not null,
  unique_key text not null,
  op_id text not null,
  primary key (failover_id, class_name)
);

create table if not exists plane_cell_resources (
  cell_id text primary key,
  sampled_at timestamptz not null,
  payload jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists plane_resource_history (
  cell_id text not null references plane_cells(cell_id) on delete cascade,
  kind text not null,
  resource_id text not null,
  bucket_ms bigint not null,
  sampled_ms bigint not null,
  values jsonb not null,
  partial boolean not null,
  primary key(cell_id,kind,resource_id,bucket_ms)
);
create index if not exists plane_resource_history_age on plane_resource_history(bucket_ms);
create index if not exists plane_r2_scan_history on plane_cell_ops(cell_id,resource_key)
  where kind='R2_STATS' and status='DONE';
create index if not exists plane_r2_stats_latest on plane_cell_ops(cell_id,resource_key,seq desc)
  where kind='R2_STATS';
create index if not exists plane_r2_stats_failures on plane_cell_ops(cell_id,resource_key,seq desc)
  where kind='R2_STATS' and status in ('FAILED','EXPIRED');
-- Repeated periodic R2 scans are health telemetry, not operation history.
-- Collapse failures left by earlier releases to the newest row per bucket so
-- they cannot mask unrelated failures in the observability ledger.
delete from plane_cell_ops o
using (
  select id, row_number() over(partition by cell_id,resource_key order by seq desc) as rn
    from plane_cell_ops
   where kind='R2_STATS' and status in ('FAILED','EXPIRED')
) ranked
where o.id=ranked.id and ranked.rn>1;

-- Older deployments constrained only (hostname, worker_id), so a global
-- unique index cannot be created unconditionally at boot: doing so would make
-- a database with legacy duplicates unable to start. Clean databases receive
-- the final database defense here. Dirty databases remain bootable, emit a
-- plane warning, and require the explicit migrateHostnames operator flow;
-- that flow audits canonical duplicates and never deletes user data.
--
-- This block is intentionally near the end of schema application. PostgreSQL
-- table locks are transaction-scoped, so keeping the critical section here
-- minimizes how long legacy/API writers are blocked while still closing the
-- race between representation checks and exact-index creation.
do $$
begin
  -- Keep row writers out while checking representation and creating the
  -- exact-column index. SHARE conflicts with writers' ROW EXCLUSIVE lock but
  -- not with the CREATE INDEX performed by this same transaction.
  execute 'lock table plane_hostnames in share mode';

  -- SQL cannot implement the migration module's IDNA/punycode conversion. It
  -- therefore recognizes only rows already stored in canonical ASCII LDH form
  -- (lowercase labels, no root dot, valid label edges/lengths). Uppercase or
  -- trailing-dot rows are representation-only updates; Unicode rows may be
  -- representation-only too, but only the TypeScript canonicalizer can decide.
  -- Invalid ASCII rows are treated just as conservatively: defer enforcement
  -- and let the explicit operator migration diagnose them.
  if exists (
    select 1
      from plane_hostnames
     where length(hostname) > 253
        or hostname !~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'
  ) then
    raise warning 'plane_hostnames contains non-canonical or invalid hostnames; global unique index deferred';
  elsif exists (
    select 1
      from (
        -- Once every row is canonical, lower/rtrim is identical to the exact
        -- hostname. Keeping this defensive form also makes the duplicate
        -- precheck conservative if the shape check above is ever loosened.
        select lower(rtrim(hostname, '.')) as hostname_key
          from plane_hostnames
         group by lower(rtrim(hostname, '.'))
        having count(*) > 1
      ) duplicates
  ) then
    raise warning 'plane_hostnames contains duplicate hostnames; global unique index deferred';
  else
    begin
      execute 'create unique index if not exists plane_hostnames_hostname_unique on plane_hostnames(hostname)';
    exception
      when unique_violation then
        -- Defensive catch for an unexpected writer/lock ordering failure.
        -- Deferral is safer than making the plane unbootable.
        raise warning 'plane_hostnames duplicate raced schema migration; global unique index deferred';
    end;
  end if;
end $$;

-- The retired mapping continues to reserve its prefix after detach. Only this
-- table holds encrypted remote credentials; resource catalogues stay public-safe.
create table if not exists plane_r2_mounts (
  bucket_id text primary key,
  cell_id text not null,
  team_id text not null,
  namespace text not null,
  target jsonb not null,
  credentials text,
  version uuid not null,
  probe_id uuid,
  probe_key text unique,
  next_credentials text,
  state text not null check(state in ('pending','ready','failed','detached')),
  checked_at timestamptz,
  initialized boolean not null default false
);
alter table plane_r2_mounts add column if not exists last_probe text;
create index if not exists plane_r2_mount_namespace on plane_r2_mounts(namespace);
alter table plane_r2_mounts add column if not exists detach_op text;
alter table plane_r2_mounts add column if not exists temporary_until timestamptz;

-- Per-queue message retention desired by the control plane. NULL means the
-- runtime default (four days); a present value is whole seconds in the
-- runtime-supported 60 second to 14 day range and is applied through a
-- QUEUE_CONFIG cell op.
alter table plane_queues add column if not exists message_retention_period_seconds integer
  check (message_retention_period_seconds between 60 and 1209600);

alter table plane_queues add column if not exists http_pull boolean not null default false;

alter table plane_queues add column if not exists http_dead_letter_queue_id text;
alter table plane_queues add column if not exists http_dead_letter_queue text;
alter table plane_queues add column if not exists http_max_retries integer;
update plane_queues q set http_max_retries=coalesce((
  select (o.payload->>'max_retries')::integer from plane_cell_ops o
   where o.cell_id=q.cluster_id and o.resource_key=q.queue_id and o.kind='QUEUE_HTTP_CONFIG'
   order by o.seq desc limit 1
),3) where q.http_max_retries is null;
alter table plane_queues alter column http_max_retries set default 3;
alter table plane_queues alter column http_max_retries set not null;
-- R2 public access: buckets can expose objects over HTTP through a
-- plane-synthesized system worker. Domains are desired state; the worker's
-- hostname claims are materialized from them whenever public access or any
-- domain exists.
alter table plane_r2_buckets add column if not exists public_access boolean not null default false;
create table if not exists plane_r2_bucket_domains (
  bucket_name text not null references plane_r2_buckets(bucket_name) on delete cascade,
  hostname text not null,
  created_at timestamptz not null default now(),
  primary key (bucket_name, hostname)
);
create unique index if not exists plane_r2_bucket_domains_hostname on plane_r2_bucket_domains(hostname);

create table if not exists plane_oauth_clients (
  client_id text primary key,
  client_secret_hash text,
  client_name text not null,
  redirect_uris jsonb not null,
  token_endpoint_auth_method text not null default 'none',
  scope text not null default 'mcp',
  grant_types jsonb not null,
  response_types jsonb not null,
  client_uri text,
  logo_uri text,
  tos_uri text,
  policy_uri text,
  contacts jsonb,
  software_id text,
  software_version text,
  application_type text,
  created_at timestamptz not null default now(),
  expires_at timestamptz
);
-- Unused-registration expiry: a dynamically registered client that is never
-- authorized expires (expires_at is stamped at registration and cleared when
-- an authorization code is issued for it) and is then pruned by retention and
-- by the registration path itself. Legacy rows get 30 days from creation;
-- rows that already produced a code or token are used clients and keep a null
-- expiry, so this backfill only ever touches never-used registrations.
alter table plane_oauth_clients add column if not exists expires_at timestamptz;
create index if not exists idx_plane_oauth_clients_expires_at
  on plane_oauth_clients(expires_at) where expires_at is not null;
create index if not exists idx_plane_oauth_clients_created_at
  on plane_oauth_clients(created_at);

create table if not exists plane_oauth_authorization_codes (
  code_hash text primary key,
  client_id text not null,
  redirect_uri text not null,
  scope text not null,
  resource text not null,
  code_challenge text not null,
  principal_type text not null,
  principal_id text not null,
  principal_credential text,
  credential_fingerprint text not null,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists idx_plane_oauth_codes_client on plane_oauth_authorization_codes(client_id);
-- Credential-scrubbing and client-cleanup retention queries filter by expiry.
create index if not exists idx_plane_oauth_codes_expires_at
  on plane_oauth_authorization_codes(expires_at);

create table if not exists plane_oauth_tokens (
  access_token_hash text primary key,
  refresh_token_hash text unique,
  client_id text not null,
  resource text not null,
  scope text not null,
  principal_type text not null,
  principal_id text not null,
  principal_credential text,
  credential_fingerprint text not null,
  authorization_code_hash text,
  access_token_expires_at timestamptz not null,
  refresh_token_expires_at timestamptz not null,
  revoked_at timestamptz,
  replaced_by_hash text,
  created_at timestamptz not null default now()
);
create index if not exists idx_plane_oauth_tokens_client on plane_oauth_tokens(client_id);
alter table plane_oauth_tokens add column if not exists authorization_code_hash text;
create index if not exists idx_plane_oauth_tokens_code on plane_oauth_tokens(authorization_code_hash);
-- Legacy unused-registration backfill (see plane_oauth_clients above); placed
-- here because it reads the code/token tables created just above.
update plane_oauth_clients c
   set expires_at = c.created_at + interval '30 days'
 where c.expires_at is null
   and not exists (select 1 from plane_oauth_tokens t where t.client_id = c.client_id)
   and not exists (select 1 from plane_oauth_authorization_codes a where a.client_id = c.client_id);

-- Projects and project environments (containers-unified-design §5.2). A
-- project groups resources of one team; an environment is the network and
-- service-binding boundary inside it. Workers and standalone containers share
-- one name namespace per environment (enforced by per-table unique indexes
-- plus a cross-table check under an advisory lock in the write path).
-- Legacy workers without a project keep environment_id null and their old
-- same-tenant binding semantics.
create table if not exists plane_projects (
  project_id text primary key,
  team_id text not null,
  name text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (team_id, name)
);
create table if not exists plane_project_environments (
  environment_id text primary key,
  project_id text not null references plane_projects(project_id) on delete cascade,
  name text not null,
  egress_mode text not null default 'internet' check (egress_mode in ('internet','none')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, name)
);
alter table plane_workers add column if not exists environment_id text
  references plane_project_environments(environment_id);

-- Idempotent migration of the pre-project grouping (team, project_name,
-- environment_name) into real rows. Ids are derived from the names so a
-- re-run (or two replicas racing under the schema lock) converges on the
-- same rows instead of minting duplicates.
insert into plane_projects (project_id, team_id, name)
select distinct 'prj_' || substr(md5(team_id || '/' || project_name), 1, 20), team_id, project_name
  from plane_workers
 where project_name is not null
on conflict do nothing;
insert into plane_project_environments (environment_id, project_id, name)
select distinct 'env_' || substr(md5(w.team_id || '/' || w.project_name || '/' || w.environment_name), 1, 20),
       p.project_id, w.environment_name
  from plane_workers w
  join plane_projects p on p.team_id = w.team_id and p.name = w.project_name
 where w.project_name is not null and w.environment_name is not null
on conflict do nothing;
update plane_workers w
   set environment_id = e.environment_id
  from plane_projects p
  join plane_project_environments e on e.project_id = p.project_id
 where w.environment_id is null
   and w.project_name is not null
   and p.team_id = w.team_id and p.name = w.project_name and e.name = w.environment_name;

-- "One worker per project environment" became "names unique per environment".
drop index if exists plane_workers_project_environment;
create unique index if not exists plane_workers_environment_name
  on plane_workers(environment_id, name) where environment_id is not null;
create index if not exists plane_workers_environment on plane_workers(environment_id)
  where environment_id is not null;

-- Standalone containers (containers-unified-design §5.3). A container lives in
-- exactly one project environment; its image, ports, env, volumes and runtime
-- knobs are an immutable deployment spec and `active_deployment_id` selects
-- the one the cell runs. Rows are soft-deleted so the deletion tombstone and
-- the volume retention window survive the user-visible delete.
alter table plane_teams add column if not exists allow_member_container_deploy boolean not null default false;
create table if not exists plane_containers (
  container_id text primary key,
  team_id text not null,
  cluster_id text not null,
  environment_id text not null references plane_project_environments(environment_id),
  name text not null,
  active_deployment_id text,
  status text not null default 'ACTIVE',
  rollback_retention integer not null default 10,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create unique index if not exists plane_containers_environment_name
  on plane_containers(environment_id, name) where deleted_at is null;
create unique index if not exists plane_containers_team_cell_name
  on plane_containers(team_id, cluster_id, name) where deleted_at is null;
create index if not exists plane_containers_cell on plane_containers(cluster_id) where deleted_at is null;

-- Compose deploy intent (issue #1775). Compose services still commit one by
-- one, but the natural intent key (cell/team/revision), the planned service
-- names and per-service completion survive a plane restart. Containers carry
-- the intent id so a retry can distinguish its own partial stack from an
-- unrelated name collision, and the startup/job reconciler can visibly
-- interrupt and eventually roll back an abandoned attempt.
create table if not exists plane_compose_deploy_intents (
  intent_id text primary key,
  team_id text not null,
  cell_id text not null,
  project_name text not null,
  environment_name text not null,
  revision text not null,
  status text not null
    check (status in ('deploying','deployed','interrupted','failed','rolled_back')),
  planned_names jsonb not null,
  completed_names jsonb not null default '[]'::jsonb,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  interrupted_at timestamptz,
  completed_at timestamptz
);
create index if not exists plane_compose_deploy_intents_scope
  on plane_compose_deploy_intents(team_id, cell_id, revision);
create index if not exists plane_compose_deploy_intents_recovery
  on plane_compose_deploy_intents(status, updated_at)
  where status in ('deploying','interrupted','failed');
alter table plane_containers add column if not exists compose_intent_id text
  references plane_compose_deploy_intents(intent_id) on delete set null;
create index if not exists plane_containers_compose_intent
  on plane_containers(compose_intent_id) where compose_intent_id is not null;
-- A soft-deleted container is retention/backup state and can outlive the
-- project environment it belonged to (notably the volume-backup policy that
-- must keep pruning archives after the volume itself is purged). Environment
-- deletion detaches only those tombstoned rows; live containers still require
-- an environment, enforced by this partial-shape check because PostgreSQL has
-- no conditional NOT NULL.
alter table plane_containers alter column environment_id drop not null;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'plane_containers_live_environment' and connamespace = current_schema()::regnamespace) then
    alter table plane_containers add constraint plane_containers_live_environment
      check (deleted_at is not null or environment_id is not null);
  end if;
end
$$;
-- Deployment rows written before freeze metadata existed are deliberately
-- marked `legacy`: they may have a digest-looking image string, but the plane
-- cannot prove that the complete resolved input and environment were frozen.
-- New rows explicitly write `frozen`, the bare image digest, sorted env keys
-- and a reference to one sealed environment snapshot.
create table if not exists plane_container_env_snapshots (
  snapshot_id text primary key,
  container_id text not null references plane_containers(container_id) on delete cascade,
  ciphertext text not null,
  created_at timestamptz not null default now()
);
create index if not exists plane_container_env_snapshots_container
  on plane_container_env_snapshots(container_id, created_at desc);
create table if not exists plane_container_deployments (
  deployment_id text primary key,
  container_id text not null references plane_containers(container_id) on delete cascade,
  spec jsonb not null,
  cause text not null,
  created_by text,
  image_digest text,
  freeze_state text not null default 'legacy',
  env_snapshot_id text,
  env_keys jsonb not null default '[]'::jsonb,
  source_commit text,
  created_at timestamptz not null default now()
);
create index if not exists plane_container_deployments_container
  on plane_container_deployments(container_id, created_at desc);
-- Post-deploy TLS audit summary. The audit is asynchronous best-effort
-- evidence about custom hostnames attached to the container; NULL means the
-- audit has not completed (or there was no verified custom hostname to audit).
alter table plane_container_deployments add column if not exists tls_audit jsonb;
alter table plane_containers add column if not exists rollback_retention integer not null default 10;
-- Per-app sealed build environment (image build pipeline §6): the same
-- SecretsCipher-sealed shape as the Worker git build environment, stored on
-- the container that owns the builds and decrypted only into a runner claim.
alter table plane_containers add column if not exists build_environment text;
alter table plane_containers add column if not exists build_env_revision text;
alter table plane_container_deployments add column if not exists image_digest text;
alter table plane_container_deployments add column if not exists freeze_state text not null default 'legacy';
alter table plane_container_deployments add column if not exists env_snapshot_id text;
alter table plane_container_deployments add column if not exists env_keys jsonb not null default '[]'::jsonb;
alter table plane_container_deployments add column if not exists source_commit text;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'plane_containers_rollback_retention' and connamespace = current_schema()::regnamespace) then
    alter table plane_containers add constraint plane_containers_rollback_retention
      check (rollback_retention between 1 and 100);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'plane_container_deployments_freeze_state' and connamespace = current_schema()::regnamespace) then
    alter table plane_container_deployments add constraint plane_container_deployments_freeze_state
      check (freeze_state in ('legacy', 'frozen'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'plane_container_deployments_env_snapshot' and connamespace = current_schema()::regnamespace) then
    alter table plane_container_deployments add constraint plane_container_deployments_env_snapshot
      foreign key (env_snapshot_id) references plane_container_env_snapshots(snapshot_id) on delete set null;
  end if;
end
$$;

alter table plane_git_repositories add column if not exists target_type text;
alter table plane_git_repositories add column if not exists container_id text;
alter table plane_git_repositories add column if not exists container_name text;
update plane_git_repositories set target_type='worker' where target_type is null;
alter table plane_git_repositories alter column target_type set default 'worker';
alter table plane_git_repositories alter column target_type set not null;
alter table plane_git_repositories alter column worker_id drop not null;
alter table plane_git_repositories alter column worker_name drop not null;
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_repositories_target_type_check'
       and conrelid = 'plane_git_repositories'::regclass
  ) then
    alter table plane_git_repositories
      add constraint plane_git_repositories_target_type_check
      check (target_type in ('worker','app'));
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_repositories_target_shape_check'
       and conrelid = 'plane_git_repositories'::regclass
  ) then
    alter table plane_git_repositories
      add constraint plane_git_repositories_target_shape_check
      check (
        (
          target_type = 'worker'
          and worker_id is not null
          and worker_name is not null
          and container_id is null
          and container_name is null
        ) or (
          target_type = 'app'
          and worker_id is null
          and worker_name is null
          and container_id is not null
          and container_name is not null
        )
      );
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_repositories_container_fk'
       and conrelid = 'plane_git_repositories'::regclass
  ) then
    alter table plane_git_repositories
      add constraint plane_git_repositories_container_fk
      foreign key (container_id) references plane_containers(container_id) on delete cascade;
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_repositories_container_unique'
       and conrelid = 'plane_git_repositories'::regclass
  ) then
    alter table plane_git_repositories
      add constraint plane_git_repositories_container_unique unique (container_id);
  end if;
end
$$;

-- App-target build settings (docs/app-git-sources.md §4.3). Worker rows keep
-- these columns NULL; the strict API sentence rejects Worker-only fields on an
-- app binding. The sealed build environment is not duplicated here: app build
-- secrets live on the container row (containerBuildEnvironment.ts) and the
-- enqueue path reuses them.
alter table plane_git_repositories add column if not exists strategy_preference text;
alter table plane_git_repositories add column if not exists dockerfile_path text;
alter table plane_git_repositories add column if not exists build_target text;
alter table plane_git_repositories add column if not exists build_args jsonb;
alter table plane_git_repositories add column if not exists build_overrides jsonb;
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_repositories_strategy_preference_check'
       and conrelid = 'plane_git_repositories'::regclass
  ) then
    alter table plane_git_repositories
      add constraint plane_git_repositories_strategy_preference_check
      check (strategy_preference is null or strategy_preference in ('auto','dockerfile','generated'));
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_repositories_dockerfile_path_check'
       and conrelid = 'plane_git_repositories'::regclass
  ) then
    alter table plane_git_repositories
      add constraint plane_git_repositories_dockerfile_path_check
      check (
        dockerfile_path is null
        or (
          length(dockerfile_path) between 1 and 256
          and dockerfile_path !~ '^/'
          and dockerfile_path !~ '(^|/)\.\.(/|$)'
        )
      );
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_repositories_build_target_check'
       and conrelid = 'plane_git_repositories'::regclass
  ) then
    alter table plane_git_repositories
      add constraint plane_git_repositories_build_target_check
      check (build_target is null or build_target ~ '^[A-Za-z0-9_.-]{1,128}$');
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_repositories_build_args_check'
       and conrelid = 'plane_git_repositories'::regclass
  ) then
    alter table plane_git_repositories
      add constraint plane_git_repositories_build_args_check
      check (
        build_args is null
        or (jsonb_typeof(build_args)='object' and octet_length(build_args::text) <= 65536)
      );
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_repositories_build_overrides_check'
       and conrelid = 'plane_git_repositories'::regclass
  ) then
    alter table plane_git_repositories
      add constraint plane_git_repositories_build_overrides_check
      check (
        build_overrides is null
        or (jsonb_typeof(build_overrides)='object' and octet_length(build_overrides::text) <= 16384)
      );
  end if;
  -- Worker bindings cannot carry app-only build settings. Existing worker and
  -- app rows backfill to NULL and remain valid.
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_repositories_target_fields_check'
       and conrelid = 'plane_git_repositories'::regclass
  ) then
    alter table plane_git_repositories
      add constraint plane_git_repositories_target_fields_check
      check (
        target_type = 'app'
        or (
          strategy_preference is null
          and dockerfile_path is null
          and build_target is null
          and build_args is null
          and build_overrides is null
        )
      );
  end if;
end
$$;

-- App-target source jobs (docs/app-git-sources.md §4/§8). Existing rows are
-- Worker artifact deployments; app rows carry exactly one container target and
-- an immutable snapshot of the Dockerfile build settings copied from the
-- binding at enqueue time. Job history keeps nullable repository/provider
-- metadata even when the live target or binding is later removed.
alter table plane_git_deployments add column if not exists target_type text;
alter table plane_git_deployments add column if not exists container_id text;
alter table plane_git_deployments add column if not exists container_name text;
update plane_git_deployments set target_type='worker' where target_type is null;
alter table plane_git_deployments alter column target_type set default 'worker';
alter table plane_git_deployments alter column target_type set not null;
alter table plane_git_deployments alter column worker_id drop not null;
alter table plane_git_deployments alter column worker_name drop not null;
alter table plane_git_deployments add column if not exists supersede_requested_at timestamptz;
alter table plane_git_deployments add column if not exists commit_message text;
alter table plane_git_deployments add column if not exists commit_author_login text;
alter table plane_git_deployments add column if not exists strategy_preference text;
alter table plane_git_deployments add column if not exists dockerfile_path text;
alter table plane_git_deployments add column if not exists build_target text;
alter table plane_git_deployments add column if not exists build_args jsonb;
alter table plane_git_deployments add column if not exists build_overrides jsonb;
alter table plane_git_deployments add column if not exists image_build_id text;
alter table plane_git_deployments add column if not exists container_deployment_id text;
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_deployments_target_type_check'
       and conrelid = 'plane_git_deployments'::regclass
  ) then
    alter table plane_git_deployments
      add constraint plane_git_deployments_target_type_check
      check (target_type in ('worker','app'));
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_deployments_target_shape_check'
       and conrelid = 'plane_git_deployments'::regclass
  ) then
    alter table plane_git_deployments
      add constraint plane_git_deployments_target_shape_check
      check (
        (
          target_type = 'worker'
          and worker_id is not null
          and worker_name is not null
          and container_id is null
          and container_name is null
        ) or (
          target_type = 'app'
          and worker_id is null
          and worker_name is null
          and container_id is not null
          and container_name is not null
        )
      );
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_deployments_container_fk'
       and conrelid = 'plane_git_deployments'::regclass
  ) then
    alter table plane_git_deployments
      add constraint plane_git_deployments_container_fk
      foreign key (container_id) references plane_containers(container_id) on delete cascade;
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_deployments_commit_message_check'
       and conrelid = 'plane_git_deployments'::regclass
  ) then
    alter table plane_git_deployments
      add constraint plane_git_deployments_commit_message_check
      check (commit_message is null or octet_length(commit_message) <= 100000);
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_deployments_commit_author_login_check'
       and conrelid = 'plane_git_deployments'::regclass
  ) then
    alter table plane_git_deployments
      add constraint plane_git_deployments_commit_author_login_check
      check (commit_author_login is null or length(commit_author_login) between 1 and 100);
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_deployments_strategy_preference_check'
       and conrelid = 'plane_git_deployments'::regclass
  ) then
    alter table plane_git_deployments
      add constraint plane_git_deployments_strategy_preference_check
      check (strategy_preference is null or strategy_preference in ('auto','dockerfile','generated'));
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_deployments_dockerfile_path_check'
       and conrelid = 'plane_git_deployments'::regclass
  ) then
    alter table plane_git_deployments
      add constraint plane_git_deployments_dockerfile_path_check
      check (
        dockerfile_path is null
        or (
          length(dockerfile_path) between 1 and 256
          and dockerfile_path !~ '^/'
          and dockerfile_path !~ '(^|/)\.\.(/|$)'
        )
      );
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_deployments_build_target_check'
       and conrelid = 'plane_git_deployments'::regclass
  ) then
    alter table plane_git_deployments
      add constraint plane_git_deployments_build_target_check
      check (build_target is null or build_target ~ '^[A-Za-z0-9_.-]{1,128}$');
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_deployments_build_args_check'
       and conrelid = 'plane_git_deployments'::regclass
  ) then
    alter table plane_git_deployments
      add constraint plane_git_deployments_build_args_check
      check (
        build_args is null
        or (jsonb_typeof(build_args)='object' and octet_length(build_args::text) <= 65536)
      );
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_deployments_build_overrides_check'
       and conrelid = 'plane_git_deployments'::regclass
  ) then
    alter table plane_git_deployments
      add constraint plane_git_deployments_build_overrides_check
      check (
        build_overrides is null
        or (jsonb_typeof(build_overrides)='object' and octet_length(build_overrides::text) <= 16384)
      );
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_deployments_image_build_id_check'
       and conrelid = 'plane_git_deployments'::regclass
  ) then
    alter table plane_git_deployments
      add constraint plane_git_deployments_image_build_id_check
      check (image_build_id is null or image_build_id ~ '^bld_[0-9a-f]{24}$');
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_deployments_container_deployment_id_check'
       and conrelid = 'plane_git_deployments'::regclass
  ) then
    alter table plane_git_deployments
      add constraint plane_git_deployments_container_deployment_id_check
      check (container_deployment_id is null or container_deployment_id ~ '^dep_[0-9a-f]{20}$');
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_deployments_target_fields_check'
       and conrelid = 'plane_git_deployments'::regclass
  ) then
    alter table plane_git_deployments
      add constraint plane_git_deployments_target_fields_check
      check (
        target_type = 'app'
        or (
          strategy_preference is null
          and dockerfile_path is null
          and build_target is null
          and build_args is null
          and build_overrides is null
          and image_build_id is null
          and container_deployment_id is null
        )
      );
  end if;
end
$$;
create index if not exists plane_git_deployments_container_created
  on plane_git_deployments (container_id, created_at desc) where container_id is not null;
create unique index if not exists plane_git_deployments_delivery_container
  on plane_git_deployments (delivery_id, container_id) where container_id is not null;
create unique index if not exists plane_git_deployments_container_commit_queued
  on plane_git_deployments (container_id, commit_sha)
  where status = 'QUEUED' and container_id is not null;

-- Terminal timestamps also recognize the app checkout handoff. The original
-- deployment-table check was unnamed in early databases, so drop its stable
-- generated name only while installing the named replacement.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_deployments_finished_terminal_check'
       and conrelid = 'plane_git_deployments'::regclass
  ) then
    alter table plane_git_deployments drop constraint if exists plane_git_deployments_check1;
    alter table plane_git_deployments
      add constraint plane_git_deployments_finished_terminal_check
      check (
        finished_at is null
        or status in ('HANDED_OFF','SUCCEEDED','FAILED','SUPERSEDED','CANCELED','SKIPPED')
      );
  end if;
end
$$;

-- HANDED_OFF is the terminal checkout handoff for app targets; PACKING is its
-- context-producing progress state. Worker artifact deployments keep the
-- original BUILDING/UPLOADING/DEPLOYING/VERIFYING path.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_deployments_status_check'
       and pg_get_constraintdef(oid) like '%HANDED_OFF%'
  ) then
    alter table plane_git_deployments drop constraint if exists plane_git_deployments_status_check;
    alter table plane_git_deployments add constraint plane_git_deployments_status_check
      check (status in ('QUEUED','CLONING','BUILDING','PACKING','UPLOADING','DEPLOYING','VERIFYING','HANDED_OFF','SUCCEEDED','FAILED','SUPERSEDED','CANCELED','SKIPPED'));
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_deployment_events_state_check'
       and pg_get_constraintdef(oid) like '%HANDED_OFF%'
  ) then
    alter table plane_git_deployment_events drop constraint if exists plane_git_deployment_events_state_check;
    alter table plane_git_deployment_events add constraint plane_git_deployment_events_state_check
      check (state in ('QUEUED','CLONING','BUILDING','PACKING','UPLOADING','DEPLOYING','VERIFYING','HANDED_OFF','SUCCEEDED','FAILED','SUPERSEDED','CANCELED','SKIPPED'));
  end if;
end
$$;

-- Pre-deploy backups that gated this deployment (issue #363): a list of
-- { backupId, volumeId, status, bytes, sha256 }. Empty for deployments that
-- had no pre-deploy policy (or whose image-major condition did not match).
-- Kept on the deployment row so the history explains why a deploy waited.
alter table plane_container_deployments
  add column if not exists pre_deploy_backups jsonb not null default '[]'::jsonb;

-- Image-build deployment metadata (image build pipeline §8.2). Existing
-- rows are image deployments that were activated when they were inserted, so
-- the additive defaults backfill a populated table to ACTIVE/image without
-- changing the served spec. `spec` becomes nullable only for a BUILDING row;
-- the check below is what lets a future first build reserve history before a
-- digest exists while keeping every rollback-able row self-contained.
alter table plane_container_deployments add column if not exists status text;
update plane_container_deployments set status='ACTIVE' where status is null;
alter table plane_container_deployments alter column status set default 'ACTIVE';
alter table plane_container_deployments alter column status set not null;
alter table plane_container_deployments add column if not exists source text;
update plane_container_deployments set source='image' where source is null;
alter table plane_container_deployments alter column source set default 'image';
alter table plane_container_deployments alter column source set not null;
alter table plane_container_deployments add column if not exists source_ref text;
alter table plane_container_deployments add column if not exists build_id text;
alter table plane_container_deployments add column if not exists error_code text;
alter table plane_container_deployments add column if not exists error_message text;
alter table plane_container_deployments add column if not exists activated_at timestamptz;
alter table plane_container_deployments add column if not exists finished_at timestamptz;
update plane_container_deployments
   set activated_at=created_at
 where status='ACTIVE' and activated_at is null;
alter table plane_container_deployments alter column spec drop not null;
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'plane_containers_status_check'
  ) then
    alter table plane_containers add constraint plane_containers_status_check
      check (status in ('ACTIVE','BUILDING','ERROR','DELETED','STOPPED'));
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_container_deployments_status_check'
  ) then
    alter table plane_container_deployments add constraint plane_container_deployments_status_check
      check (status in ('BUILDING','ACTIVE','FAILED','CANCELED','SUPERSEDED'));
  end if;
  -- Guarded so a boot that already widened the check does not re-take an
  -- ACCESS EXCLUSIVE lock and re-validate every row.
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_container_deployments_source_check'
       and pg_get_constraintdef(oid) like '%github%'
  ) then
    alter table plane_container_deployments
      drop constraint if exists plane_container_deployments_source_check;
    alter table plane_container_deployments add constraint plane_container_deployments_source_check
      check (source in ('image','upload','github'));
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_container_deployments_source_ref_check'
  ) then
    alter table plane_container_deployments add constraint plane_container_deployments_source_ref_check
      check (source_ref is null or source_ref ~ '^[0-9a-f]{64}$');
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_container_deployments_build_id_check'
  ) then
    alter table plane_container_deployments add constraint plane_container_deployments_build_id_check
      check (build_id is null or build_id ~ '^bld_[0-9a-f]{24}$');
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_container_deployments_error_code_check'
  ) then
    alter table plane_container_deployments add constraint plane_container_deployments_error_code_check
      check (error_code is null or error_code ~ '^[A-Z][A-Z0-9_]{0,63}$');
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_container_deployments_error_message_check'
  ) then
    alter table plane_container_deployments add constraint plane_container_deployments_error_message_check
      check (error_message is null or length(error_message) <= 2048);
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_container_deployments_spec_presence'
  ) then
    alter table plane_container_deployments add constraint plane_container_deployments_spec_presence
      check (status='BUILDING' or spec is not null);
  end if;
end
$$;
-- `STOPPED` is a live, resource-owning container state (volumes and
-- deployments retained, no replicas started). Replace the status
-- constraint on an existing database in place.
do $$
begin
  if exists (
    select 1 from pg_constraint
     where conname = 'plane_containers_status_check'
       and conrelid = 'plane_containers'::regclass
       and pg_get_constraintdef(oid) not like '%STOPPED%'
  ) then
    alter table plane_containers drop constraint plane_containers_status_check;
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_containers_status_check'
       and conrelid = 'plane_containers'::regclass
  ) then
    alter table plane_containers
      add constraint plane_containers_status_check
      check (status in ('ACTIVE','BUILDING','ERROR','DELETED','STOPPED'));
  end if;
end
$$;

-- Pull-model image build queue. The runner-facing columns deliberately mirror
-- the git deployment lease/fencing shape, but the output is a digest-pinned
-- container image rather than a Worker artifact. Secrets and registry push
-- credentials are never stored here; they are assembled only in a claim
-- response by the internal runner endpoint.
-- Insertion order is a sequence, not `created_at`: `now()` is the transaction
-- start time, so two enqueues serialized by the per-container lock can otherwise
-- appear in the opposite order when the second transaction began while waiting.
create sequence if not exists plane_image_builds_enqueue_seq;
create table if not exists plane_image_builds (
  build_id text primary key check (build_id ~ '^bld_[0-9a-f]{24}$'),
  enqueue_seq bigint not null default nextval('plane_image_builds_enqueue_seq'),
  team_id text not null references plane_teams(team_id) on delete cascade,
  cell_id text not null,
  container_id text not null references plane_containers(container_id) on delete cascade,
  -- Nullable since build-row retention (§12.3): deployment-history pruning
  -- may remove the deployment row while the terminal build row is retained
  -- until PLANE_BUILD_RETENTION_DAYS passes. The FK is ON DELETE SET NULL
  -- (migrated below for existing databases); a non-terminal build always
  -- has its BUILDING deployment, which history pruning never removes.
  deployment_id text constraint plane_image_builds_deployment_fk
    references plane_container_deployments(deployment_id) on delete set null,
  strategy text not null check (strategy ~ '^[a-z][a-z0-9-]{0,63}$'),
  strategy_version text not null check (length(strategy_version) between 1 and 128),
  -- Requested strategy preference (`auto` until the runner resolves it) and
  -- the validated app-build overrides the claim payload carries. The resolved
  -- strategy/framework/template/detection are reported back by the runner
  -- through the state endpoint and stored below (image build pipeline §10).
  strategy_preference text not null default 'dockerfile',
  framework text,
  template_id text,
  detection jsonb,
  build_overrides jsonb not null default '{}'::jsonb,
  dockerfile_path text not null check (
    length(dockerfile_path) between 1 and 256
    and dockerfile_path !~ '^/'
    and dockerfile_path !~ '(^|/)\.\.(/|$)'
  ),
  target text check (target is null or target ~ '^[A-Za-z0-9_.-]{1,128}$'),
  build_args jsonb not null default '{}'::jsonb check (
    jsonb_typeof(build_args)='object' and octet_length(build_args::text) <= 65536
  ),
  cache_policy jsonb not null default '{"mode":"off"}'::jsonb,
  effective_dockerfile text check (
    effective_dockerfile is null or octet_length(effective_dockerfile) <= 262144
  ),
  base_images jsonb not null default '[]'::jsonb,
  source_kind text not null check (source_kind in ('upload','github')),
  source_ref text not null check (source_ref ~ '^[0-9a-f]{64}$'),
  source_commit text check (source_commit is null or source_commit ~ '^[0-9a-f]{40}$'),
  source_bytes bigint not null check (source_bytes >= 0),
  status text not null default 'QUEUED'
    check (status in ('QUEUED','PREPARING','BUILDING','PUSHING','SUCCEEDED','FAILED','CANCELED','SUPERSEDED')),
  error_code text check (error_code is null or error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  error_message text check (error_message is null or length(error_message) <= 2048),
  runner_id text check (runner_id is null or length(runner_id) <= 128),
  attempt_count integer not null default 0 check (attempt_count >= 0),
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  cancel_requested_at timestamptz,
  digest text check (digest is null or digest ~ '^sha256:[0-9a-f]{64}$'),
  image_ref text check (image_ref is null or length(image_ref) <= 512),
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz not null default now(),
  check (
    finished_at is null
    or status in ('SUCCEEDED','FAILED','CANCELED','SUPERSEDED')
  )
);
-- Existing databases receive the same monotonic enqueue order. Rows that
-- predate the column are backfilled once in their former created_at order; the
-- sequence is then placed beyond the greatest assigned value. The guarded form
-- keeps repeated boot schema application inexpensive and idempotent.
alter table plane_image_builds add column if not exists enqueue_seq bigint;
do $$
declare
  max_enqueue_seq bigint;
  sequence_last bigint;
  sequence_called boolean;
begin
  with ordered as (
    select build_id, row_number() over (order by created_at, build_id) as rn
      from plane_image_builds
     where enqueue_seq is null
  ), bounds as (
    select coalesce(max(enqueue_seq), 0) as max_seq from plane_image_builds
  )
  update plane_image_builds b
     set enqueue_seq=ordered.rn + bounds.max_seq
    from ordered, bounds
   where b.build_id=ordered.build_id
     and b.enqueue_seq is null;
  alter table plane_image_builds alter column enqueue_seq set default nextval('plane_image_builds_enqueue_seq');
  select coalesce(max(enqueue_seq), 0) into max_enqueue_seq from plane_image_builds;
  select last_value, is_called into sequence_last, sequence_called
    from plane_image_builds_enqueue_seq;
  if max_enqueue_seq > 0 and ((not sequence_called) or sequence_last < max_enqueue_seq) then
    perform setval('plane_image_builds_enqueue_seq', max_enqueue_seq, true);
  end if;
  if exists (
    select 1 from pg_attribute
     where attrelid='plane_image_builds'::regclass
       and attname='enqueue_seq'
       and not attnotnull
  ) then
    alter table plane_image_builds alter column enqueue_seq set not null;
  end if;
end
$$;
create unique index if not exists plane_image_builds_enqueue_order
  on plane_image_builds(enqueue_seq);

-- Existing databases widen the source-kind check the same way fresh ones are
-- created above, and every source kind records its provenance shape: a
-- github build's `source_ref` is the packed context SHA-256 and its
-- `source_commit` is the exact commit the context was packed from.
alter table plane_image_builds add column if not exists source_commit text;
alter table plane_image_builds add column if not exists strategy_preference text not null default 'dockerfile';
alter table plane_image_builds add column if not exists framework text;
alter table plane_image_builds add column if not exists template_id text;
alter table plane_image_builds add column if not exists detection jsonb;
alter table plane_image_builds add column if not exists base_images jsonb not null default '[]'::jsonb;
alter table plane_image_builds add column if not exists build_overrides jsonb not null default '{}'::jsonb;
-- Cache policy recorded on the job at enqueue (build-cache design §12/§15
-- step 2). Kept `off` until the per-owner worker exists; the claim sends the
-- recorded mode and treats an incomplete owner as `off`.
alter table plane_image_builds add column if not exists cache_policy jsonb
  not null default '{"mode":"off"}'::jsonb;
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'plane_image_builds_cache_policy_check'
  ) then
    alter table plane_image_builds add constraint plane_image_builds_cache_policy_check
      check (
        jsonb_typeof(cache_policy)='object'
        and cache_policy->>'mode' in ('off','per-project')
        and octet_length(cache_policy::text) <= 256
      );
  end if;
end
$$;
-- Each step is guarded so a boot that already applied it does not re-take an
-- ACCESS EXCLUSIVE lock and re-validate every row.
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'plane_image_builds_strategy_preference_check'
  ) then
    alter table plane_image_builds add constraint plane_image_builds_strategy_preference_check
      check (strategy_preference in ('auto','dockerfile','generated'));
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_image_builds_framework_check'
  ) then
    alter table plane_image_builds add constraint plane_image_builds_framework_check
      check (
        framework is null
        or framework in ('nuxt','next','sveltekit','astro','vite-spa','cra','angular','node','python','go','static')
      );
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_image_builds_template_id_check'
  ) then
    alter table plane_image_builds add constraint plane_image_builds_template_id_check
      check (
        template_id is null
        or template_id ~ '^[A-Za-z0-9][A-Za-z0-9@._-]{0,127}$'
      );
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_image_builds_detection_check'
  ) then
    alter table plane_image_builds add constraint plane_image_builds_detection_check
      check (
        detection is null
        or (jsonb_typeof(detection)='object' and octet_length(detection::text) <= 16384)
      );
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_image_builds_base_images_check'
  ) then
    alter table plane_image_builds add constraint plane_image_builds_base_images_check
      check (
        jsonb_typeof(base_images)='array' and octet_length(base_images::text) <= 16384
      );
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_image_builds_build_overrides_check'
  ) then
    alter table plane_image_builds add constraint plane_image_builds_build_overrides_check
      check (
        jsonb_typeof(build_overrides)='object' and octet_length(build_overrides::text) <= 16384
      );
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_image_builds_source_kind_check'
       and pg_get_constraintdef(oid) like '%github%'
  ) then
    alter table plane_image_builds drop constraint if exists plane_image_builds_source_kind_check;
    alter table plane_image_builds add constraint plane_image_builds_source_kind_check
      check (source_kind in ('upload','github'));
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_image_builds_source_commit_check'
  ) then
    alter table plane_image_builds add constraint plane_image_builds_source_commit_check
      check (source_commit is null or source_commit ~ '^[0-9a-f]{40}$');
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_image_builds_source_shape_check'
  ) then
    alter table plane_image_builds add constraint plane_image_builds_source_shape_check
      check (
        (source_kind = 'github' and source_commit is not null)
        or (source_kind = 'upload' and source_commit is null)
      );
  end if;
end
$$;
create unique index if not exists plane_image_builds_deployment
  on plane_image_builds(deployment_id);
create index if not exists plane_image_builds_queue
  on plane_image_builds(enqueue_seq) where status='QUEUED';
create index if not exists plane_image_builds_container_created
  on plane_image_builds(container_id, created_at desc);
create index if not exists plane_image_builds_lease_expiry
  on plane_image_builds(lease_expires_at)
  where status in ('PREPARING','BUILDING','PUSHING') and lease_expires_at is not null;
-- One runner-visible build per container. The claim query also filters this,
-- and the partial unique index is the race-safe database invariant when two
-- expiries/reclaims overlap.
create unique index if not exists plane_image_builds_one_active_per_container
  on plane_image_builds(container_id)
  where status in ('PREPARING','BUILDING','PUSHING');
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'plane_container_deployments_build_fk'
  ) then
    alter table plane_container_deployments add constraint plane_container_deployments_build_fk
      foreign key (build_id) references plane_image_builds(build_id) on delete set null;
  end if;
end
$$;
create unique index if not exists plane_container_deployments_build_id_unique
  on plane_container_deployments(build_id) where build_id is not null;
-- Converge existing databases on the SET NULL deployment FK above: the
-- original inline constraint was auto-named, so drop that exact name before
-- adding the named one. Terminal build rows then survive deployment-history
-- pruning until build-row retention removes them (§12.3).
do $$
begin
  if exists (
    select 1 from pg_constraint where conname = 'plane_image_builds_deployment_id_fkey'
  ) then
    alter table plane_image_builds drop constraint plane_image_builds_deployment_id_fkey;
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_image_builds_deployment_fk'
  ) then
    alter table plane_image_builds add constraint plane_image_builds_deployment_fk
      foreign key (deployment_id) references plane_container_deployments(deployment_id)
      on delete set null;
  end if;
end
$$;
alter table plane_image_builds alter column deployment_id drop not null;
create index if not exists plane_image_builds_retention
  on plane_image_builds(finished_at)
  where status in ('SUCCEEDED','FAILED','CANCELED','SUPERSEDED');

-- Build-image GC ledger (§12.2): one row per digest whose registry tags the
-- periodic GC has fully deleted (per-tag progress is tracked below). Rollback
-- refuses a collected digest with
-- OF_DEPLOYMENT_IMAGE_GONE instead of silently re-pulling a missing image.
-- build_id is a plain identifier, not a foreign key: the build row may be
-- pruned by retention long before rollback stops consulting this ledger.
-- A later successful build of the same digest clears the row at activation.
create table if not exists plane_collected_build_images (
  registry text not null check (length(registry) between 1 and 253),
  repository text not null check (length(repository) between 1 and 255),
  digest text not null check (digest ~ '^sha256:[0-9a-f]{64}$'),
  tag text not null check (length(tag) between 1 and 128),
  team_id text not null,
  container_id text not null references plane_containers(container_id) on delete cascade,
  build_id text,
  collected_at timestamptz not null default now(),
  primary key (registry, repository, digest)
);
create index if not exists plane_collected_build_images_container
  on plane_collected_build_images(container_id, digest);

-- Per-tag deletion progress for build-image GC (§12.2). Several succeeded
-- build tags in one repository can point at the same digest, so each deleted
-- tag is recorded here before the digest-level collection above is retired.
-- The digest row is only written (and the image blob ledger only forgotten)
-- once no uncollected succeeded build tag references that digest.
create table if not exists plane_collected_build_image_tags (
  registry text not null check (length(registry) between 1 and 253),
  repository text not null check (length(repository) between 1 and 255),
  tag text not null check (length(tag) between 1 and 128),
  digest text not null check (digest ~ '^sha256:[0-9a-f]{64}$'),
  team_id text not null,
  container_id text not null references plane_containers(container_id) on delete cascade,
  build_id text,
  collected_at timestamptz not null default now(),
  primary key (registry, repository, tag)
);
create index if not exists plane_collected_build_image_tags_container
  on plane_collected_build_image_tags(container_id, digest);

-- Redacted build-stage captures. The byte cap is the same bounded capture
-- shape as Worker git stage logs; retention deletes rows with their build.
create table if not exists plane_build_stage_logs (
  build_id text not null references plane_image_builds(build_id) on delete cascade,
  attempt integer not null check (attempt > 0),
  stage text not null check (stage in ('prepare','build','push')),
  stdout text not null,
  stderr text not null,
  truncated boolean not null,
  created_at timestamptz not null default now(),
  primary key (build_id, attempt, stage)
);
-- Tighten the first-release 4 MiB combined-output prototype to the design
-- invariant: 2 MiB total per (build, attempt, stage). The original inline
-- constraint was auto-named, so drop that exact auto name on existing planes
-- before converging on the explicit constraint name. Add the new constraint
-- as NOT VALID: it still checks every new row, but a legacy row above the cap
-- cannot block schema apply on boot.
alter table plane_build_stage_logs drop constraint if exists plane_build_stage_logs_check;
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'plane_build_stage_logs_output_bytes'
  ) then
    alter table plane_build_stage_logs add constraint plane_build_stage_logs_output_bytes
      check (octet_length(stdout) + octet_length(stderr) <= 2097152) not valid;
  end if;
end
$$;
create index if not exists plane_build_stage_logs_retention on plane_build_stage_logs(created_at);

-- Bounded runner state-transition events. Metadata is diagnostic only: push
-- credentials and build-secret values are memory-only claim data and must never
-- be written here.
create table if not exists plane_image_build_events (
  event_id bigserial primary key,
  build_id text not null references plane_image_builds(build_id) on delete cascade,
  state text not null
    check (state in ('QUEUED','PREPARING','BUILDING','PUSHING','SUCCEEDED','FAILED','CANCELED','SUPERSEDED')),
  step text not null default '' check (length(step) <= 64),
  message text check (message is null or length(message) <= 2048),
  metadata jsonb not null default '{}'::jsonb check (
    jsonb_typeof(metadata)='object' and octet_length(metadata::text) <= 16384
  ),
  created_at timestamptz not null default now()
);
create index if not exists plane_image_build_events_build
  on plane_image_build_events(build_id, event_id);

-- Migration rows freeze the container/deployment coordinates they need and
-- intentionally use plain identifiers rather than foreign keys: history must
-- survive later deployment pruning or removal of the migrated container.
create table if not exists plane_container_migrations (
  migration_id text primary key check (length(migration_id) between 1 and 128),
  container_id text not null,
  team_id text not null,
  environment_id text not null,
  source_cell_id text not null,
  target_cell_id text not null,
  state text not null default 'planned'
    check (state in ('planned','quiescing','moving-data','deploying','verifying','awaiting-cutover','cutover','done','rolling-back','rolled-back')),
  deployment_id text not null,
  image_digest text not null check (image_digest ~ '^[0-9a-f]{64}$'),
  spec_sha256 text not null check (spec_sha256 ~ '^[0-9a-f]{64}$'),
  env_snapshot_id text,
  -- Non-secret key/file metadata copied from the sealed env snapshot. The
  -- desired-state projection must not decrypt ciphertext; render-inputs still
  -- decrypts the snapshot itself before distributing values to the target.
  env_secret_meta jsonb,
  -- Public age recipient of the ephemeral keypair the target cell generates
  -- during planning for this migration. The private key never leaves the
  -- target runner and is never stored by the plane.
  recipient_public_key text check (
    recipient_public_key is null or recipient_public_key ~ '^age1[02-9ac-hj-np-z]{58}$'
  ),
  source_commit text check (source_commit is null or length(source_commit) <= 512),
  caller_key text not null check (length(caller_key) between 1 and 255),
  public_tcp_plan jsonb not null default '{}'::jsonb check (jsonb_typeof(public_tcp_plan) = 'object'),
  confirmation_digest text check (confirmation_digest is null or confirmation_digest ~ '^[0-9a-f]{64}$'),
  cutover_mode text not null default 'manual' check (cutover_mode in ('manual','automatic')),
  source_retention_hours integer not null default 24
    check (source_retention_hours between 1 and 168),
  source_retain_until timestamptz,
  source_cleanup_state text not null default 'pending'
    check (source_cleanup_state in ('pending','retained','cleaned','skipped')),
  error_code text check (error_code is null or error_code ~ '^[A-Z][A-Z0-9_]{0,127}$'),
  error_message text check (error_message is null or length(error_message) <= 1024),
  conflict jsonb check (conflict is null or jsonb_typeof(conflict) = 'object'),
  retry_count integer not null default 0 check (retry_count >= 0),
  rollback_origin_state text check (
    rollback_origin_state is null
    or rollback_origin_state in ('planned','quiescing','moving-data','deploying','verifying','awaiting-cutover')
  ),
  actor_kind text not null default 'system',
  actor_id text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  terminal_at timestamptz,
  check (source_cell_id <> target_cell_id),
  check (actor_kind in ('admin','api_key','member_key','mcp','member','worker_token','cell','git_runner','system','extension')),
  check (
    (state in ('done','rolled-back') and terminal_at is not null)
    or (state not in ('done','rolled-back') and terminal_at is null)
  ),
  constraint plane_container_migrations_env_meta_object
    check (env_secret_meta is null or jsonb_typeof(env_secret_meta) = 'object')
);
create unique index if not exists plane_container_migrations_one_active
  on plane_container_migrations(container_id)
  where state not in ('done','rolled-back');
create unique index if not exists plane_container_migrations_caller_key
  on plane_container_migrations(team_id, container_id, caller_key);
create index if not exists plane_container_migrations_team_created
  on plane_container_migrations(team_id, created_at desc);
create index if not exists plane_container_migrations_cells
  on plane_container_migrations(source_cell_id, target_cell_id, state);
alter table plane_container_migrations drop constraint if exists plane_container_migrations_actor_kind_check;
alter table plane_container_migrations add constraint plane_container_migrations_actor_kind_check
  check (actor_kind in ('admin','api_key','member_key','mcp','member','worker_token','cell','git_runner','system','extension'));
alter table plane_container_migrations add column if not exists env_secret_meta jsonb;
alter table plane_container_migrations add column if not exists recipient_public_key text;
do $$ begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_container_migrations_recipient_public_key_check'
       and conrelid = 'plane_container_migrations'::regclass
  ) then
    alter table plane_container_migrations
      add constraint plane_container_migrations_recipient_public_key_check
      check (
        recipient_public_key is null
        or recipient_public_key ~ '^age1[02-9ac-hj-np-z]{58}$'
      );
  end if;
end $$;
alter table plane_container_migrations
  add column if not exists cutover_mode text not null default 'manual'
    check (cutover_mode in ('manual','automatic'));
alter table plane_container_migrations
  add column if not exists source_retention_hours integer not null default 24
    check (source_retention_hours between 1 and 168);

-- Ordinary operator-planned migrations retain their stopped source only for
-- a bounded window. A restore seeded from a lost cell keeps the stopped
-- source shadow indefinitely: the bytes on the lost cell are operator evidence
-- and must never be garbage-collected by the restore workflow.
alter table plane_container_migrations
  add column if not exists origin_kind text not null default 'migration';
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'plane_container_migrations_origin_kind_check'
  ) then
    alter table plane_container_migrations
      add constraint plane_container_migrations_origin_kind_check
      check (origin_kind in ('migration','lost-cell-restore'));
  end if;
end $$;
do $$ begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_container_migrations_env_meta_object'
       and conrelid = 'plane_container_migrations'::regclass
  ) then
    alter table plane_container_migrations
      add constraint plane_container_migrations_env_meta_object
      check (env_secret_meta is null or jsonb_typeof(env_secret_meta) = 'object');
  end if;
end $$;

create or replace function plane_container_migrations_state_guard() returns trigger
language plpgsql as $$
begin
  if new.state = old.state then
    return new;
  end if;
  if (old.state = 'planned' and new.state = 'quiescing')
     or (old.state = 'quiescing' and new.state = 'moving-data')
     or (old.state = 'moving-data' and new.state = 'deploying')
     or (old.state = 'deploying' and new.state = 'verifying')
     or (old.state = 'verifying' and new.state = 'awaiting-cutover')
     or (old.state = 'awaiting-cutover' and new.state = 'cutover')
     -- Endpoint-plan invalidation happens before the point-of-no-return
     -- placement commit. It may return cutover to awaiting confirmation only
     -- before source retention is armed and only when the same update clears
     -- the stale confirmation digest.
     or (old.state = 'cutover' and new.state = 'awaiting-cutover'
         and old.confirmation_digest is not null and new.confirmation_digest is null
         and old.source_cleanup_state = 'pending' and new.source_cleanup_state = 'pending'
         and old.source_retain_until is null and new.source_retain_until is null)
     or (old.state = 'cutover' and new.state = 'done')
     or (old.state in ('planned','quiescing','moving-data','deploying','verifying','awaiting-cutover')
         and new.state = 'rolling-back')
     or (old.state = 'rolling-back' and new.state = 'rolled-back') then
    return new;
  end if;
  raise exception 'invalid container migration transition: % -> %', old.state, new.state using errcode = '23514';
end
$$;
drop trigger if exists plane_container_migrations_state_guard on plane_container_migrations;
create trigger plane_container_migrations_state_guard before update of state on plane_container_migrations
  for each row execute function plane_container_migrations_state_guard();

create table if not exists plane_container_migration_steps (
  migration_id text not null references plane_container_migrations(migration_id) on delete cascade,
  step_key text not null check (length(step_key) between 1 and 128),
  attempt integer not null check (attempt >= 1),
  input_hash text not null check (input_hash ~ '^[0-9a-f]{64}$'),
  input jsonb not null check (jsonb_typeof(input) = 'object'),
  status text not null default 'PENDING'
    check (status in ('PENDING','RUNNING','DONE','FAILED','CONFLICT','SKIPPED','ROLLED_BACK')),
  idempotency_key text not null check (length(idempotency_key) between 1 and 512),
  cell_op_id text check (cell_op_id is null or length(cell_op_id) <= 255),
  publication_cell_id text check (publication_cell_id is null or length(publication_cell_id) <= 255),
  publication_revision bigint check (publication_revision is null or publication_revision >= 1),
  output jsonb check (output is null or jsonb_typeof(output) = 'object'),
  error jsonb check (error is null or jsonb_typeof(error) = 'object'),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  primary key (migration_id, step_key, attempt),
  check (
    (status in ('DONE','FAILED','CONFLICT','SKIPPED','ROLLED_BACK') and finished_at is not null)
    or (status in ('PENDING','RUNNING') and finished_at is null)
  )
);
create unique index if not exists plane_container_migration_steps_idempotency
  on plane_container_migration_steps(idempotency_key);
create index if not exists plane_container_migration_steps_migration
  on plane_container_migration_steps(migration_id, step_key, attempt desc);

-- Per-migration volume state. Quiescing records the final backup identity
-- here; later restore steps add their own evidence to the same row. Backup
-- history itself stays in plane_volume_backups, so this row is a pointer to
-- the current migration generation, not a replacement for that history.
create table if not exists plane_container_migration_volumes (
  migration_id text not null references plane_container_migrations(migration_id) on delete cascade,
  volume_id text not null,
  volume_name text not null check (length(volume_name) between 1 and 128),
  mount_path text not null check (length(mount_path) between 1 and 1024),
  backup_id text,
  backup_op_id text,
  backup_status text check (
    backup_status is null
    or backup_status in ('PENDING','RUNNING','UPLOADING','DONE','FAILED','EXPIRED')
  ),
  backup_object_key text,
  backup_bytes bigint check (backup_bytes is null or backup_bytes >= 0),
  backup_sha256 text check (backup_sha256 is null or backup_sha256 ~ '^[0-9a-f]{64}$'),
  -- True only when this migration protected the backup. An operator-requested
  -- protection keeps its own provenance and is never cleared by migration
  -- cleanup.
  backup_protected_by_migration boolean not null default false,
  backup_protection_released_at timestamptz,
  -- Target-volume probe and staged-restore evidence for the data-move step.
  -- `target_probe_state` is READY only after the target cell's non-destructive
  -- prepare phase succeeded; unknown/conflicting probes are recorded as
  -- CONFLICT and the migration never mints an apply for this volume.
  target_probe_state text check (
    target_probe_state is null or target_probe_state in ('PENDING','READY','CONFLICT')
  ),
  target_probe_evidence jsonb check (
    target_probe_evidence is null or jsonb_typeof(target_probe_evidence) = 'object'
  ),
  restore_id text,
  restore_prepare_op_id text,
  restore_apply_op_id text,
  restore_stage_id text,
  restore_status text,
  restore_bytes bigint check (restore_bytes is null or restore_bytes >= 0),
  restore_file_count bigint check (restore_file_count is null or restore_file_count >= 0),
  restore_pre_volume text,
  restore_error text,
  restored_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (migration_id, volume_id)
);
alter table plane_container_migration_volumes add column if not exists backup_protection_released_at timestamptz;
alter table plane_container_migration_volumes add column if not exists target_probe_state text;
alter table plane_container_migration_volumes add column if not exists target_probe_evidence jsonb;
alter table plane_container_migration_volumes add column if not exists restore_id text;
alter table plane_container_migration_volumes add column if not exists restore_prepare_op_id text;
alter table plane_container_migration_volumes add column if not exists restore_apply_op_id text;
alter table plane_container_migration_volumes add column if not exists restore_stage_id text;
alter table plane_container_migration_volumes add column if not exists restore_status text;
alter table plane_container_migration_volumes add column if not exists restore_bytes bigint;
alter table plane_container_migration_volumes add column if not exists restore_file_count bigint;
alter table plane_container_migration_volumes add column if not exists restore_pre_volume text;
alter table plane_container_migration_volumes add column if not exists restore_error text;
alter table plane_container_migration_volumes add column if not exists restored_at timestamptz;
do $$
begin
  if not exists (select 1 from pg_constraint
                  where conname = 'plane_container_migration_volumes_target_probe_state_check') then
    alter table plane_container_migration_volumes
      add constraint plane_container_migration_volumes_target_probe_state_check
      check (target_probe_state is null or target_probe_state in ('PENDING','READY','CONFLICT'));
  end if;
  if not exists (select 1 from pg_constraint
                  where conname = 'plane_container_migration_volumes_target_probe_evidence_check') then
    alter table plane_container_migration_volumes
      add constraint plane_container_migration_volumes_target_probe_evidence_check
      check (target_probe_evidence is null or jsonb_typeof(target_probe_evidence) = 'object');
  end if;
end
$$;
create index if not exists plane_container_migration_volumes_backup
  on plane_container_migration_volumes(backup_id) where backup_id is not null;
create index if not exists plane_container_migration_volumes_restore
  on plane_container_migration_volumes(restore_id) where restore_id is not null;

create table if not exists plane_container_migration_events (
  event_id bigserial primary key,
  migration_id text not null references plane_container_migrations(migration_id) on delete cascade,
  kind text not null check (kind in ('state','step')),
  state text check (
    state is null
    or state in ('planned','quiescing','moving-data','deploying','verifying','awaiting-cutover','cutover','done','rolling-back','rolled-back')
  ),
  step_key text check (step_key is null or length(step_key) between 1 and 128),
  attempt integer check (attempt is null or attempt >= 1),
  status text check (
    status is null
    or status in ('PENDING','RUNNING','DONE','FAILED','CONFLICT','SKIPPED','ROLLED_BACK')
  ),
  actor_kind text not null default 'system',
  actor_id text not null default '',
  details jsonb not null default '{}'::jsonb check (jsonb_typeof(details) = 'object'),
  created_at timestamptz not null default now(),
  check (actor_kind in ('admin','api_key','member_key','mcp','member','worker_token','cell','git_runner','system','extension')),
  check (
    (kind = 'state' and state is not null and step_key is null and attempt is null and status is null)
    or (kind = 'step' and state is null and step_key is not null and attempt is not null and status is not null)
  )
);
create index if not exists plane_container_migration_events_migration
  on plane_container_migration_events(migration_id, event_id);
alter table plane_container_migration_events drop constraint if exists plane_container_migration_events_actor_kind_check;
alter table plane_container_migration_events add constraint plane_container_migration_events_actor_kind_check
  check (actor_kind in ('admin','api_key','member_key','mcp','member','worker_token','cell','git_runner','system','extension'));

create or replace function plane_container_migration_events_guard() returns trigger
language plpgsql as $$
begin
  raise exception 'plane_container_migration_events is append-only' using errcode = '42501';
end
$$;
drop trigger if exists plane_container_migration_events_immutable on plane_container_migration_events;
create trigger plane_container_migration_events_immutable before update or delete on plane_container_migration_events
  for each row execute function plane_container_migration_events_guard();


-- Compressed build-context uploads (image build pipeline §9.1). Rows are
-- team/cell/name scoped but deliberately do not reference plane_containers:
-- create-from-upload must be able to use a context before the app exists.
-- The object key is server-minted from the upload id; bytes live in the
-- dedicated container-upload object store, never in Postgres.
create table if not exists plane_container_uploads (
  upload_id text primary key check (upload_id ~ '^upl_[0-9a-f]{24}$'),
  team_id text not null references plane_teams(team_id) on delete cascade,
  cell_id text not null,
  container_name text not null,
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  bytes bigint not null check (bytes >= 0),
  storage_key text not null check (storage_key ~ '^upl_[0-9a-f]{24}$'),
  status text not null default 'READY' check (status in ('READY','CONSUMED','EXPIRED')),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  used_at timestamptz
);
create index if not exists plane_container_uploads_team
  on plane_container_uploads(team_id, status, expires_at);
create index if not exists plane_container_uploads_expiry
  on plane_container_uploads(expires_at, upload_id) where status <> 'EXPIRED';
create unique index if not exists plane_container_uploads_ready_digest
  on plane_container_uploads(team_id, cell_id, container_name, sha256)
  where status = 'READY';
-- Container secrets live apart from the worker-keyed plane_secrets (whose
-- primary key and cascade are on worker_id). Values are SecretsCipher
-- ciphertext; render-inputs exposes them as `ctrsec:<containerId>:<NAME>`.
create table if not exists plane_container_secrets (
  container_id text not null references plane_containers(container_id) on delete cascade,
  key text not null,
  value text not null,
  as_file boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (container_id, key)
);
-- Named volumes. Deleting the container retains them for 7 days
-- (`retain_until`); the purge tombstone is recorded once the window passes or
-- on an explicit `?purgeVolumes=1`.
create table if not exists plane_container_volumes (
  volume_id text primary key,
  container_id text not null references plane_containers(container_id) on delete cascade,
  team_id text not null,
  cluster_id text not null,
  name text not null,
  size_gb integer not null,
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  retain_until timestamptz,
  purged_at timestamptz,
  unique (container_id, name)
);
-- Latest bytes used, from the hosting cell's report (`containers[].volumes`).
-- Null until a cell that samples volume usage reports it.
alter table plane_container_volumes add column if not exists used_bytes bigint;
alter table plane_container_volumes add column if not exists used_bytes_at timestamptz;
-- Container tombstones (CONTRACT CHANGE 1): emitted as top-level
-- `containerDeletions` for 7 days after they are recorded. `delivered_revision`
-- is the publication that most recently carried the row. Rows from a PENDING
-- publication are re-emitted first (a complete snapshot replaces the previous
-- one, so the cell may apply only the newest revision); free slots are filled
-- with new rows. Once the delivery is APPLIED/ACKED the rows stay out of later
-- snapshots and the publication carries the remainder. Rejected, expired and
-- superseded publications release their rows for retry.
create table if not exists plane_container_deletions (
  id bigserial primary key,
  team_id text not null,
  cluster_id text not null,
  container_id text not null,
  volume_id text,
  revision bigint not null,
  created_at timestamptz not null default now()
);
alter table plane_container_deletions add column if not exists delivered_revision bigint;
create index if not exists plane_container_deletions_cell on plane_container_deletions(cluster_id, created_at);
create index if not exists plane_container_deletions_undelivered
  on plane_container_deletions(cluster_id, created_at, id)
  where delivered_revision is null;
-- Platform-wide, append-only audit log (docs/security/audit-log.md). The
-- actor is a principal kind plus a non-secret id; `details` never carries
-- secret values (sanitized in src/audit.ts).
create table if not exists plane_audit_events (
  id bigserial primary key,
  occurred_at timestamptz not null default now(),
  actor_kind text not null default 'system',
  actor_id text not null default '',
  team_id text,
  action text not null,
  resource_kind text not null default '',
  resource_id text not null default '',
  outcome text not null default 'success',
  request_id text,
  source_ip text,
  details jsonb not null default '{}'::jsonb
);
-- Upgrade the container-operations shape (PR #229) in place.
do $$
begin
  if exists (select 1 from information_schema.columns
              where table_schema = current_schema() and table_name = 'plane_audit_events'
                and column_name = 'created_at') then
    alter table plane_audit_events rename column created_at to occurred_at;
    alter table plane_audit_events rename column target_kind to resource_kind;
    alter table plane_audit_events rename column target_id to resource_id;
    alter table plane_audit_events rename column detail to details;
    alter table plane_audit_events rename column actor to actor_id;
    alter table plane_audit_events alter column team_id drop not null;
    alter table plane_audit_events add column actor_kind text not null default 'system';
    update plane_audit_events set
      actor_kind = case when actor_id = 'admin' then 'admin'
                        when actor_id like 'apikey:%' then 'api_key'
                        else 'member' end,
      actor_id = case when actor_id like 'apikey:%' then substr(actor_id, 8) else actor_id end;
  end if;
end
$$;
alter table plane_audit_events add column if not exists outcome text not null default 'success';
alter table plane_audit_events add column if not exists request_id text;
alter table plane_audit_events add column if not exists source_ip text;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'plane_audit_events_outcome') then
    alter table plane_audit_events add constraint plane_audit_events_outcome
      check (outcome in ('success', 'denied', 'failed'));
  end if;
  -- Recreate unconditionally so a database created before 'deploy_hook'
  -- existed gains it on the next boot; the window is startup-only.
  alter table plane_audit_events drop constraint if exists plane_audit_events_actor_kind;
  alter table plane_audit_events add constraint plane_audit_events_actor_kind
    check (actor_kind in ('admin', 'api_key', 'member_key', 'mcp', 'member', 'worker_token', 'cell', 'git_runner', 'system', 'deploy_hook', 'r2_token', 'extension'));
end
$$;
drop index if exists plane_audit_events_team;
create index if not exists plane_audit_events_time on plane_audit_events(occurred_at desc);
create index if not exists plane_audit_events_team_time on plane_audit_events(team_id, occurred_at desc);
create index if not exists plane_audit_events_action_time on plane_audit_events(action, occurred_at desc);
create index if not exists plane_audit_events_actor on plane_audit_events(actor_kind, actor_id, id desc);

do $$
begin
  if exists (
    select 1 from pg_constraint
     where conname = 'plane_audit_events_actor_kind'
       and pg_get_constraintdef(oid) not like '%member_key%'
  ) then
    alter table plane_audit_events drop constraint plane_audit_events_actor_kind;
    alter table plane_audit_events add constraint plane_audit_events_actor_kind
      check (actor_kind in ('admin', 'api_key', 'member_key', 'mcp', 'member', 'worker_token', 'cell', 'git_runner', 'system'));
  end if;
end
$$;

-- Append-only: rows are never updated; deletes are allowed only to the
-- retention sweep, which sets `openflare.audit_prune` locally.
create or replace function plane_audit_events_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' and coalesce(current_setting('openflare.audit_prune', true), '') = 'on' then
    return old;
  end if;
  raise exception 'plane_audit_events is append-only' using errcode = '42501';
end
$$;
drop trigger if exists plane_audit_events_immutable on plane_audit_events;
create trigger plane_audit_events_immutable before update or delete on plane_audit_events
  for each row execute function plane_audit_events_guard();

-- Hostnames route to exactly one worker or one standalone container port.
alter table plane_hostnames add column if not exists container_id text
  references plane_containers(container_id) on delete cascade;
alter table plane_hostnames add column if not exists container_port text;
alter table plane_hostnames alter column worker_id drop not null;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'plane_hostnames_one_owner') then
    alter table plane_hostnames add constraint plane_hostnames_one_owner
      check (num_nonnulls(worker_id, container_id) = 1);
  end if;
end $$;
create index if not exists plane_hostnames_container on plane_hostnames(container_id) where container_id is not null;

-- Per-claimant verification challenges for custom hostnames. The claim row
-- is singular — one worker or container holds the pending claim at a time —
-- but a bare pending claim must not be a squat: any other worker or
-- container can take out its own challenge for the same name, and whoever
-- proves the TXT record first verifies. Rows are keyed to the claimant so a
-- renewal never displaces another claimant's proof-in-progress, they expire
-- with the challenge window, and they cascade away with the claimant. The
-- winning verification deletes every challenge for the hostname.
create table if not exists plane_hostname_challenges (
  hostname text not null,
  worker_id text references plane_workers(id) on delete cascade,
  container_id text references plane_containers(container_id) on delete cascade,
  token text not null,
  container_port text,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint plane_hostname_challenges_one_claimant
    check (num_nonnulls(worker_id, container_id) = 1)
);
create unique index if not exists plane_hostname_challenges_claimant
  on plane_hostname_challenges (hostname, coalesce(worker_id, ''), coalesce(container_id, ''));
create index if not exists plane_hostname_challenges_worker_owner
  on plane_hostname_challenges (worker_id, hostname) where worker_id is not null;
create index if not exists plane_hostname_challenges_container_owner
  on plane_hostname_challenges (container_id, hostname) where container_id is not null;

-- Hostname release tombstones (docs/security/domain-lifecycle.md). A cell
-- keeps serving its last accepted snapshot until it pulls the next one or
-- the snapshot expires (24 h protocol maximum), so deleting a hostname row
-- does not instantly remove the route everywhere. Every release of a
-- VERIFIED (routable) claim — explicit detach, worker/container/team/cell
-- deletion through ON DELETE CASCADE alike — is recorded here by trigger,
-- and claimHostname refuses a directly-routable re-claim by a different team
-- until the cooldown has passed. Claims that must prove DNS control first
-- (CUSTOM/PENDING) are not held back. `team_id` on the claim row is the
-- owning team at claim time; it is what survives a cascade, when the owner
-- row itself is already gone.
alter table plane_hostnames add column if not exists team_id text;
alter table plane_hostnames add column if not exists claimed_at timestamptz;
update plane_hostnames set claimed_at = coalesce(verified_at, now()) where claimed_at is null;
alter table plane_hostnames alter column claimed_at set default clock_timestamp();
alter table plane_hostnames alter column claimed_at set not null;
update plane_hostnames h set team_id = w.team_id
  from plane_workers w
 where h.team_id is null and h.worker_id = w.id;
update plane_hostnames h set team_id = ct.team_id
  from plane_containers ct
 where h.team_id is null and h.container_id = ct.container_id;
create table if not exists plane_hostname_releases (
  hostname text primary key,
  team_id text,
  kind text not null,
  released_at timestamptz not null default now()
);
create or replace function plane_hostnames_record_release() returns trigger
language plpgsql as $$
begin
  if old.status = 'VERIFIED' then
    insert into plane_hostname_releases (hostname, team_id, kind, released_at)
    values (old.hostname, old.team_id, old.kind, now())
    on conflict (hostname) do update
      set team_id = excluded.team_id,
          kind = excluded.kind,
          -- A same-team reclaim-and-release cycle must not refresh the
          -- cooldown: the releasing team is exempt from it, so overwriting
          -- released_at on every cycle would let the former owner block
          -- every other team from the name indefinitely. Only a release by
          -- a different team starts a fresh window.
          released_at = case
            when plane_hostname_releases.team_id is not distinct from excluded.team_id
            then plane_hostname_releases.released_at
            else excluded.released_at
          end;
  end if;
  return null;
end
$$;
drop trigger if exists plane_hostnames_release on plane_hostnames;
create trigger plane_hostnames_release after delete on plane_hostnames
  for each row execute function plane_hostnames_record_release();
-- Private registry pull credentials (containers-unified-design §7). Team
-- owned; `credential_ref` (`rc_<24 hex>`) is the cell-global key render-inputs
-- publishes under `containerRegistry`, and the value containers name in
-- `imageCredentialRef`. `registry` is normalized (Docker Hub = `docker.io`)
-- and `repository_prefix` ends in `/`; the password is SecretsCipher
-- ciphertext. `revision` bumps on every rotation.
create table if not exists plane_registry_credentials (
  credential_ref text primary key,
  team_id text not null references plane_teams(team_id) on delete cascade,
  name text not null,
  registry text not null,
  username text not null,
  password text not null,
  repository_prefix text not null,
  revision bigint not null default 1,
  -- `user` credentials are managed through the public API. `build_registry_pull`
  -- is the hidden per-team read credential the plane mints for built images: a
  -- container may name it, but it cannot be listed, edited or deleted through
  -- the member-facing routes (image build pipeline §7.3).
  kind text not null default 'user',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (team_id, name)
);
alter table plane_registry_credentials add column if not exists kind text not null default 'user';
-- Registry credentials must not outlive their team. Older schemas stored only a
-- plain `team_id`, so deleting a team left the ciphertext rows behind and a
-- recycled `team_id` inherited the previous owner's private-registry password
-- through the list, lookup and render-input paths. Purge whatever those schemas
-- orphaned, then enforce the cascade the other team-scoped tables already have.
delete from plane_registry_credentials c
 where not exists (select 1 from plane_teams t where t.team_id = c.team_id);
-- A team id may already have been reused before the upgrade. The replacement
-- team row was inserted after every credential the previous incarnation owned,
-- and a credential can never legitimately predate the team it belongs to, so
-- drop those rows as well instead of leaving them readable by the new owner.
delete from plane_registry_credentials c
 using plane_teams t
 where t.team_id = c.team_id
   and c.created_at < t.created_at;
do $$ begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_registry_credentials_team_id_fkey'
       and conrelid = 'plane_registry_credentials'::regclass
  ) then
    alter table plane_registry_credentials
      add constraint plane_registry_credentials_team_id_fkey
      foreign key (team_id) references plane_teams(team_id) on delete cascade;
  end if;
end $$;
do $$ begin
  if not exists (select 1 from pg_constraint where conname='plane_registry_credentials_kind_check') then
    alter table plane_registry_credentials add constraint plane_registry_credentials_kind_check
      check (kind in ('user','build_registry_pull'));
  end if;
end $$;
-- At most one hidden credential of each system kind per team. The reserved
-- name already keeps user credentials apart, but the index makes the minter's
-- uniqueness contract explicit.
create unique index if not exists plane_registry_credentials_system_team
  on plane_registry_credentials(team_id, kind) where kind <> 'user';

-- Standalone container runtime state as the cell's of-container-runner
-- reports it (design §4.7: runner status.json -> cell-controller ->
-- POST /api/internal/clusters/:id/of/containers/status). Observational only:
-- every push is a full snapshot of the cell, so rows absent from the latest
-- push are dropped. `observed_at` orders pushes (an older one is ignored).
create table if not exists plane_cell_container_status (
  cluster_id text primary key,
  revision bigint not null,
  assignment_error text,
  observed_at timestamptz not null,
  received_at timestamptz not null default now()
);
create table if not exists plane_container_runtime (
  container_id text not null references plane_containers(container_id) on delete cascade,
  cluster_id text not null,
  deployment_id text not null,
  desired_replicas integer not null,
  ready_replicas integer not null,
  error text,
  observed_at timestamptz not null,
  constraint plane_container_runtime_cell_pkey primary key (container_id, cluster_id)
);
create index if not exists plane_container_runtime_cell on plane_container_runtime(cluster_id);
-- Migration intentionally lets a stopped source shadow and a runnable target
-- shadow report the same container_id from different cells. Upgrade pre-keyed
-- tables once, then keep the cell-scoped key stable/idempotent.
alter table plane_container_runtime drop constraint if exists plane_container_runtime_pkey;
do $$ begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_container_runtime_cell_pkey'
       and conrelid = 'plane_container_runtime'::regclass
  ) then
    alter table plane_container_runtime
      add constraint plane_container_runtime_cell_pkey primary key (container_id, cluster_id);
  end if;
end $$;
create table if not exists plane_container_instances (
  container_id text not null references plane_containers(container_id) on delete cascade,
  instance_id text not null,
  cluster_id text not null,
  deployment_id text not null,
  state text not null,
  restarts integer not null default 0,
  started_at timestamptz,
  last_exit integer,
  observed_at timestamptz not null,
  constraint plane_container_instances_cell_pkey primary key (container_id, cluster_id, instance_id)
);
create index if not exists plane_container_instances_cell on plane_container_instances(cluster_id);
alter table plane_container_instances drop constraint if exists plane_container_instances_pkey;
do $$ begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_container_instances_cell_pkey'
       and conrelid = 'plane_container_instances'::regclass
  ) then
    alter table plane_container_instances
      add constraint plane_container_instances_cell_pkey primary key (container_id, cluster_id, instance_id);
  end if;
end $$;
-- Runner-reported public TCP exposure states (`listening` / `bind_failed` …),
-- replaced on every status push like the rest of the runtime row.
alter table plane_container_runtime add column if not exists public_tcp jsonb;
-- Runner-confirmed stopped desired state from the latest status push.
alter table plane_container_runtime add column if not exists stopped boolean not null default false;
-- Containers created from a template (containers-templates-design §2).
alter table plane_containers add column if not exists template_id text;
alter table plane_containers add column if not exists template_major text;

-- Multi-service application stacks (issue #1902). A stack is control-plane
-- metadata only: every member remains an ordinary standalone container with
-- its own immutable deployments, while the membership rows preserve the
-- service key, dependency edges and primary flag from the catalog template
-- or compose file that created the set. Stack rows reference their
-- environment with ON DELETE CASCADE because only live containers can stay
-- attached to an environment; once the environment is removed the grouping
-- has no live meaning either.
create table if not exists plane_container_stacks (
  stack_id text primary key,
  team_id text not null,
  environment_id text not null references plane_project_environments(environment_id) on delete cascade,
  source_kind text not null check (source_kind in ('catalog','compose')),
  source text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists plane_container_stacks_environment
  on plane_container_stacks(environment_id);
create table if not exists plane_container_stack_members (
  container_id text primary key references plane_containers(container_id) on delete cascade,
  stack_id text not null references plane_container_stacks(stack_id) on delete cascade,
  service_key text not null,
  primary_service boolean not null default false,
  depends_on jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  unique(stack_id, service_key)
);
create index if not exists plane_container_stack_members_stack
  on plane_container_stack_members(stack_id);

-- Generated values shared by several services of one catalog stack. The
-- value itself is never stored here. Each reference keeps the materialized
-- entry template with the shared token still in place, sealed like a secret
-- because it can embed other generated sensitive values. Rotating the value
-- renders that template again in every referencing container.
create table if not exists plane_container_stack_values (
  value_id text primary key,
  stack_id text not null references plane_container_stacks(stack_id) on delete cascade,
  token text not null,
  helper text not null,
  sensitive boolean not null,
  definition jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(stack_id, token)
);
create table if not exists plane_container_stack_value_refs (
  value_id text not null references plane_container_stack_values(value_id) on delete cascade,
  container_id text not null references plane_containers(container_id) on delete cascade,
  kind text not null check (kind in ('env','secret')),
  key text not null,
  template_sealed text not null,
  created_at timestamptz not null default now(),
  primary key(value_id, container_id, kind, key)
);
create index if not exists plane_container_stack_value_refs_container
  on plane_container_stack_value_refs(container_id);

-- Public TCP exposures of standalone container `tcp` ports
-- (containers-public-tcp-design §4.3). Kept apart from the deployment spec
-- so a redeploy or rollback never moves a host port. A released row keeps
-- its port out of the pool until `reusable_after` (cooldown) so a stale
-- client never reaches another tenant's service on a recycled port.
create table if not exists plane_container_public_ports (
  id bigserial primary key,
  cluster_id text not null,
  team_id text not null,
  container_id text not null references plane_containers(container_id) on delete cascade,
  port_name text not null,
  host_port integer not null check (host_port between 1024 and 65535),
  allow_cidrs jsonb not null,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  released_at timestamptz,
  reusable_after timestamptz
);
alter table plane_container_public_ports
  add column if not exists show_unverified_connection boolean not null default false;
create unique index if not exists plane_container_public_ports_active
  on plane_container_public_ports(cluster_id, host_port) where released_at is null;
create unique index if not exists plane_container_public_ports_one_per_port
  on plane_container_public_ports(container_id, port_name) where released_at is null;
create index if not exists plane_container_public_ports_cooldown
  on plane_container_public_ports(cluster_id, reusable_after) where released_at is not null;

-- Inbound TCP routes of Workers (feature `tcpIngress`): each row opens one
-- public port on the cell that hands accepted connections to the worker's
-- `connect(socket)` handler. A port is unique per cell. Routes render only
-- while the worker lives on that cell (`plane_workers.cluster_id`), the cell
-- claims the capability and the feature is on for the team. A deleted
-- route keeps its port out of the pool until `reusable_after` (the same
-- cooldown as container public ports) so a stale client never reaches
-- another tenant's worker on a recycled port. Deleting the worker drops its
-- rows outright (cascade); the port is then free at once.
create table if not exists plane_worker_tcp_routes (
  id bigserial primary key,
  cluster_id text not null,
  team_id text not null,
  worker_id text not null references plane_workers(id) on delete cascade,
  port integer not null check (port between 1024 and 65535),
  hostname text,
  allow_cidrs jsonb not null,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  released_at timestamptz,
  reusable_after timestamptz
);
create unique index if not exists plane_worker_tcp_routes_active
  on plane_worker_tcp_routes(cluster_id, port) where released_at is null;
create index if not exists plane_worker_tcp_routes_worker
  on plane_worker_tcp_routes(worker_id) where released_at is null;
create index if not exists plane_worker_tcp_routes_cooldown
  on plane_worker_tcp_routes(cluster_id, reusable_after) where released_at is not null;

-- Metrics moved to the SQLite metrics store: plane_cell_metrics no longer
-- receives reports. Archive the tenant CPU still held only in its raw rows
-- (idempotent; old rows are kept for rollback until a later drop).
insert into plane_team_cpu_usage(team_id,sampled_at,cell_id,cpu_ms)
select t.team_id,r.sampled_at,r.cell_id,s.cpu_ms from plane_cell_metrics r
cross join lateral plane_usage_report_cpu(r.payload) s
join plane_teams t on t.team_id=s.team_id and r.sampled_at>=t.created_at
order by t.team_id,r.sampled_at,r.cell_id on conflict do nothing;

-- PR preview deployments (docs/previews.md). Settings are per repository
-- binding and opt-in: a binding without a row (or with enabled=false) never
-- builds a pull request. Preview-only environment values are sealed with the
-- plane secrets cipher and are the ONLY runtime values a preview receives;
-- the production Worker's vars and secrets are never copied.
--
-- The same row serves Worker and standalone-app bindings. App-only cost
-- controls live here too; the settings API validates them per target kind so
-- an app update cannot set Worker-only fields and a Worker update cannot set
-- app-only fields. `idle_stop_after_seconds` is nullable: a newly created row
-- defaults to 24 hours, while an explicit null disables idle stopping.
create table if not exists plane_git_preview_settings (
  binding_id text primary key references plane_git_repositories(binding_id) on delete cascade,
  enabled boolean not null default false,
  ttl_seconds integer not null default 604800 check (ttl_seconds between 3600 and 7776000),
  approval_label text check (
    approval_label is null or (length(approval_label) between 1 and 100)
  ),
  access_mode text not null default 'TOKEN' check (access_mode in ('TOKEN','PUBLIC')),
  allow_resource_bindings boolean not null default false,
  idle_stop_after_seconds integer default 86400 check (
    idle_stop_after_seconds is null
    or idle_stop_after_seconds between 900 and 604800
  ),
  instance_preset text not null default 'lite' check (instance_preset in ('lite','basic')),
  port_name text check (
    port_name is null or port_name ~ '^[a-z0-9]([a-z0-9-]{0,13}[a-z0-9])?$'
  ),
  volume_mode text not null default 'NONE' check (volume_mode in ('NONE','EPHEMERAL')),
  ephemeral_volume_size_gb integer not null default 1 check (
    ephemeral_volume_size_gb between 1 and 5
  ),
  environment text,
  updated_at timestamptz not null default now()
);
alter table plane_git_preview_settings
  add column if not exists idle_stop_after_seconds integer default 86400 check (
    idle_stop_after_seconds is null
    or idle_stop_after_seconds between 900 and 604800
  );
alter table plane_git_preview_settings
  add column if not exists instance_preset text not null default 'lite' check (
    instance_preset in ('lite','basic')
  );
alter table plane_git_preview_settings
  add column if not exists port_name text check (
    port_name is null or port_name ~ '^[a-z0-9]([a-z0-9-]{0,13}[a-z0-9])?$'
  );
alter table plane_git_preview_settings
  add column if not exists volume_mode text not null default 'NONE' check (
    volume_mode in ('NONE','EPHEMERAL')
  );
alter table plane_git_preview_settings
  add column if not exists ephemeral_volume_size_gb integer not null default 1 check (
    ephemeral_volume_size_gb between 1 and 5
  );

alter table plane_team_quotas
  add column if not exists previews_max integer not null default 10 check (previews_max >= 0);
-- App previews are capped separately and lower than the combined preview cap:
-- a container consumes memory, disk and image storage continuously.
alter table plane_team_quotas
  add column if not exists app_previews_max integer not null default 3 check (
    app_previews_max >= 0
  );

-- Image-build upload intake quota. NULL means the plane's platform default;
-- zero disables build-context uploads for the team.
alter table plane_team_quotas
  add column if not exists upload_storage_bytes bigint check (upload_storage_bytes >= 0);

-- Image-build execution quotas (§13.1). NULL means the platform default; zero
-- disables builds for the team. Monthly counters are derived from terminal
-- `plane_image_builds` rows rather than stored here.
alter table plane_team_quotas
  add column if not exists build_concurrency integer check (build_concurrency >= 0);
alter table plane_team_quotas
  add column if not exists builds_month integer check (builds_month >= 0);
alter table plane_team_quotas
  add column if not exists build_minutes_month integer check (build_minutes_month >= 0);

-- Image storage quota (§13.1). NULL means the platform default; zero disables
-- the completion check, mirroring the registry-side opt-out.
alter table plane_team_quotas
  add column if not exists image_storage_bytes bigint check (image_storage_bytes >= 0);

-- Unique image blobs the team references through activated build images.
-- Completion records the declared manifest blobs here so the image storage
-- quota charges a shared layer once per team, not once per image (§13.3).
-- The plane records digests and sizes only; layer bytes stay in the registry.
create table if not exists plane_team_image_blobs (
  team_id text not null references plane_teams(team_id) on delete cascade,
  registry text not null,
  repository text not null,
  image_digest text not null check (image_digest ~ '^sha256:[0-9a-f]{64}$'),
  digest text not null check (digest ~ '^sha256:[0-9a-f]{64}$'),
  bytes bigint not null check (bytes >= 0),
  primary key (team_id, registry, repository, image_digest, digest)
);
create index if not exists plane_team_image_blobs_image_idx
  on plane_team_image_blobs (registry, repository, image_digest);

-- One row per pull request preview lifetime. Terminal rows (CLOSED, EXPIRED,
-- DELETED, ORPHANED) are kept for history; at most one live row exists per
-- (binding, pull request). The preview Worker/container and its hostname are
-- removed at teardown, so neither is a foreign key here.
--
-- `target_type` distinguishes the existing Worker previews from standalone-app
-- previews. Worker rows keep the base/preview Worker columns; app rows carry
-- the production and preview container ids/names, the selected HTTP port, the
-- hidden preview environment and the last authenticated activity timestamp.
-- The target-shape check rejects a row with both or neither shape.
create table if not exists plane_git_previews (
  preview_id text primary key check (preview_id ~ '^[a-z0-9]{26}$'),
  binding_id text references plane_git_repositories(binding_id) on delete set null,
  base_worker_id text,
  team_id text not null,
  cell_id text not null,
  provider text not null check (provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  pr_number integer not null check (pr_number > 0),
  is_fork boolean not null,
  head_branch text check (head_branch is null or length(head_branch) <= 255),
  head_sha text not null check (head_sha ~ '^[0-9a-f]{40}$'),
  approved_sha text check (approved_sha is null or approved_sha ~ '^[0-9a-f]{40}$'),
  worker_id text,
  worker_name text check (worker_name is null or worker_name ~ '^pr-[0-9]+--[a-z0-9-]+$'),
  target_type text not null default 'worker' check (target_type in ('worker','app')),
  base_container_id text,
  base_container_name text,
  preview_container_id text,
  preview_container_name text,
  port_name text check (
    port_name is null or port_name ~ '^[a-z0-9]([a-z0-9-]{0,13}[a-z0-9])?$'
  ),
  hidden_environment_id text,
  last_activity_at timestamptz,
  hostname text not null,
  access_mode text not null check (access_mode in ('TOKEN','PUBLIC')),
  access_token text,
  access_token_sha256 text check (
    access_token_sha256 is null or access_token_sha256 ~ '^[0-9a-f]{64}$'
  ),
  status text not null check (status in (
    'AWAITING_APPROVAL','QUOTA_BLOCKED','BLOCKED','ACTIVE','IDLE_STOPPED','TEARDOWN_PENDING',
    'CLOSED','EXPIRED','DELETED','ORPHANED'
  )),
  status_reason text check (status_reason is null or length(status_reason) <= 512),
  teardown_status text check (teardown_status is null or teardown_status in ('CLOSED','EXPIRED','DELETED','ORPHANED')),
  last_deployment_id text,
  worker_created boolean not null default false,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  closed_at timestamptz,
  constraint plane_git_previews_target_shape_check check (
    (
      target_type = 'worker'
      and base_worker_id is not null
      and worker_id is not null
      and worker_name is not null
      and base_container_id is null
      and base_container_name is null
      and preview_container_id is null
      and preview_container_name is null
      and port_name is null
      and hidden_environment_id is null
      and last_activity_at is null
    ) or (
      target_type = 'app'
      and base_worker_id is null
      and worker_id is null
      and worker_name is null
      and base_container_id is not null
      and base_container_name is not null
    )
  ),
  check ((access_mode = 'TOKEN') = (access_token_sha256 is not null))
);
-- Existing databases may have the pre-app Worker shape. Add the target columns
-- and relax the Worker-only NOT NULLs before the shape check is enforced.
alter table plane_git_previews add column if not exists target_type text;
update plane_git_previews set target_type='worker' where target_type is null;
alter table plane_git_previews alter column target_type set default 'worker';
alter table plane_git_previews alter column target_type set not null;
alter table plane_git_previews alter column base_worker_id drop not null;
alter table plane_git_previews alter column worker_id drop not null;
alter table plane_git_previews alter column worker_name drop not null;
alter table plane_git_previews add column if not exists base_container_id text;
alter table plane_git_previews add column if not exists base_container_name text;
alter table plane_git_previews add column if not exists preview_container_id text;
alter table plane_git_previews add column if not exists preview_container_name text;
alter table plane_git_previews add column if not exists port_name text check (
  port_name is null or port_name ~ '^[a-z0-9]([a-z0-9-]{0,13}[a-z0-9])?$'
);
alter table plane_git_previews add column if not exists hidden_environment_id text;
alter table plane_git_previews add column if not exists last_activity_at timestamptz;
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_previews_target_type_check'
       and conrelid = 'plane_git_previews'::regclass
  ) then
    alter table plane_git_previews
      add constraint plane_git_previews_target_type_check
      check (target_type in ('worker','app'));
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_previews_target_shape_check'
       and conrelid = 'plane_git_previews'::regclass
  ) then
    alter table plane_git_previews
      add constraint plane_git_previews_target_shape_check check (
        (
          target_type = 'worker'
          and base_worker_id is not null
          and worker_id is not null
          and worker_name is not null
          and base_container_id is null
          and base_container_name is null
          and preview_container_id is null
          and preview_container_name is null
          and port_name is null
          and hidden_environment_id is null
          and last_activity_at is null
        ) or (
          target_type = 'app'
          and base_worker_id is null
          and worker_id is null
          and worker_name is null
          and base_container_id is not null
          and base_container_name is not null
        )
      );
  end if;
end
$$;
-- `IDLE_STOPPED` is a live, resource-owning app state. Replace the Worker-only
-- status constraint on an existing database in place.
do $$
begin
  if exists (
    select 1 from pg_constraint
     where conname = 'plane_git_previews_status_check'
       and conrelid = 'plane_git_previews'::regclass
       and pg_get_constraintdef(oid) not like '%IDLE_STOPPED%'
  ) then
    alter table plane_git_previews drop constraint plane_git_previews_status_check;
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_previews_status_check'
       and conrelid = 'plane_git_previews'::regclass
  ) then
    alter table plane_git_previews
      add constraint plane_git_previews_status_check
      check (status in (
        'AWAITING_APPROVAL','QUOTA_BLOCKED','BLOCKED','ACTIVE','IDLE_STOPPED','TEARDOWN_PENDING',
        'CLOSED','EXPIRED','DELETED','ORPHANED'
      ));
  end if;
end
$$;
-- Live uniqueness and the sweep index cover IDLE_STOPPED because a stopped
-- preview still owns its record, hostname, image and ephemeral volumes.
do $$
begin
  if exists (
    select 1 from pg_indexes
     where schemaname = current_schema()
       and indexname = 'plane_git_previews_live'
       and indexdef not like '%IDLE_STOPPED%'
  ) then
    drop index plane_git_previews_live;
  end if;
  if exists (
    select 1 from pg_indexes
     where schemaname = current_schema()
       and indexname = 'plane_git_previews_live_worker'
       and indexdef not like '%IDLE_STOPPED%'
  ) then
    drop index plane_git_previews_live_worker;
  end if;
  if exists (
    select 1 from pg_indexes
     where schemaname = current_schema()
       and indexname = 'plane_git_previews_sweep'
       and indexdef not like '%IDLE_STOPPED%'
  ) then
    drop index plane_git_previews_sweep;
  end if;
end
$$;
create unique index if not exists plane_git_previews_live
  on plane_git_previews (binding_id, pr_number)
  where status in ('AWAITING_APPROVAL','QUOTA_BLOCKED','BLOCKED','ACTIVE','IDLE_STOPPED','TEARDOWN_PENDING');
create unique index if not exists plane_git_previews_live_worker
  on plane_git_previews (worker_id)
  where status in ('AWAITING_APPROVAL','QUOTA_BLOCKED','BLOCKED','ACTIVE','IDLE_STOPPED','TEARDOWN_PENDING');
create unique index if not exists plane_git_previews_live_app
  on plane_git_previews (preview_container_id)
  where target_type='app'
    and status in ('AWAITING_APPROVAL','QUOTA_BLOCKED','BLOCKED','ACTIVE','IDLE_STOPPED','TEARDOWN_PENDING');
create index if not exists plane_git_previews_team
  on plane_git_previews (team_id, status);
create index if not exists plane_git_previews_sweep
  on plane_git_previews (expires_at)
  where status in ('AWAITING_APPROVAL','QUOTA_BLOCKED','BLOCKED','ACTIVE','IDLE_STOPPED','TEARDOWN_PENDING');
-- Tombstone lookups consult the latest row per (binding, pull request),
-- including terminal rows the live-only unique index does not cover.
create index if not exists plane_git_previews_binding_pr_created
  on plane_git_previews (binding_id, pr_number, created_at desc);

-- Saved Worker version previews: one row per preview lifetime of an arbitrary
-- stored version, served by a plane-owned preview Worker pinned to a clone of
-- that version. Terminal rows (DELETED, EXPIRED, ORPHANED) are kept for
-- history. The preview Worker id/name and hostname are removed at teardown,
-- so they are not foreign keys here.
create table if not exists plane_version_previews (
  preview_id text primary key check (preview_id ~ '^pv[a-z0-9]{24}$'),
  team_id text not null,
  cell_id text not null,
  base_worker_id text not null,
  base_worker_name text not null,
  version_id text not null,
  preview_worker_id text not null,
  preview_worker_name text not null,
  preview_version_id text not null,
  hostname text not null,
  access_mode text not null check (access_mode in ('TOKEN','PUBLIC')),
  access_token text,
  access_token_sha256 text check (
    access_token_sha256 is null or access_token_sha256 ~ '^[0-9a-f]{64}$'
  ),
  status text not null check (status in (
    'ACTIVE','TEARDOWN_PENDING','DELETED','EXPIRED','ORPHANED'
  )),
  status_reason text check (status_reason is null or length(status_reason) <= 512),
  teardown_status text check (teardown_status is null or teardown_status in ('DELETED','EXPIRED','ORPHANED')),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  closed_at timestamptz,
  check ((access_mode = 'TOKEN') = (access_token_sha256 is not null))
);
create unique index if not exists plane_version_previews_live_version
  on plane_version_previews (base_worker_id, version_id)
  where status in ('ACTIVE','TEARDOWN_PENDING');
create unique index if not exists plane_version_previews_live_worker
  on plane_version_previews (preview_worker_id)
  where status in ('ACTIVE','TEARDOWN_PENDING');
create index if not exists plane_version_previews_team
  on plane_version_previews (team_id, status);
create index if not exists plane_version_previews_sweep
  on plane_version_previews (expires_at)
  where status in ('ACTIVE','TEARDOWN_PENDING');

-- Commit-status outbox. Deploy state changes enqueue one row per
-- (provider, repository, commit, context); the oldest pending row is claimed
-- by a trusted git-runner, which owns the forge credentials. The external id
-- is deterministic so repeated reconciler passes coalesce onto the same row,
-- and payload_digest/delivered_digest make an unchanged status a no-op.
create table if not exists plane_git_commit_statuses (
  status_id text primary key check (status_id ~ '^cs[a-z0-9]{24}$'),
  external_id text not null unique check (external_id ~ '^[0-9a-f]{64}$'),
  provider text not null check (provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  deployment_id text references plane_git_deployments(deployment_id) on delete cascade,
  preview_id text references plane_git_previews(preview_id) on delete set null,
  team_id text,
  repo_owner text not null check (length(repo_owner) between 1 and 255),
  repo_name text not null check (length(repo_name) between 1 and 255),
  commit_sha text not null check (commit_sha ~ '^[0-9a-f]{40}$'),
  context text not null check (length(context) between 1 and 100),
  state text not null check (state in ('pending','success','failure','error')),
  description text not null check (length(description) between 1 and 140),
  target_url text check (target_url is null or length(target_url) <= 2048),
  installation_id text references plane_github_installations(installation_id) on delete cascade,
  connection_id text references plane_git_connections(connection_id) on delete cascade,
  payload_digest text not null check (payload_digest ~ '^[0-9a-f]{64}$'),
  delivered_digest text check (delivered_digest is null or delivered_digest ~ '^[0-9a-f]{64}$'),
  status text not null default 'pending'
    check (status in ('pending','sending','delivered','failed')),
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 8 check (max_attempts between 1 and 100),
  next_attempt_at timestamptz not null default now(),
  pending_since timestamptz not null default now(),
  lease_expires_at timestamptz,
  claim_id text check (claim_id is null or claim_id ~ '^cl[a-z0-9]{32}$'),
  runner_id text check (runner_id is null or length(runner_id) <= 128),
  last_error text check (last_error is null or length(last_error) <= 1000),
  last_status_code integer check (last_status_code is null or last_status_code between 0 and 599),
  delivered_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- The delivery-deadline start was added after rows already existed. An
-- unattempted pending row's updated_at is still its enqueue/replacement time;
-- for every other row created_at is the only conservative evidence that does
-- not grant a fresh 24-hour window at upgrade. Backfill before enforcing the
-- same shape a fresh install gets.
alter table plane_git_commit_statuses add column if not exists pending_since timestamptz;
update plane_git_commit_statuses
   set pending_since = case
     when status = 'pending' and attempts = 0 then updated_at
     else created_at
   end
 where pending_since is null;
alter table plane_git_commit_statuses alter column pending_since set default now();
alter table plane_git_commit_statuses alter column pending_since set not null;
create index if not exists plane_git_commit_statuses_due
  on plane_git_commit_statuses (status, next_attempt_at);
create index if not exists plane_git_commit_statuses_deployment
  on plane_git_commit_statuses (deployment_id, created_at desc);
alter table plane_git_commit_statuses add column if not exists claim_id text;
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_commit_statuses_claim_id_check'
       and conrelid = 'plane_git_commit_statuses'::regclass
  ) then
    alter table plane_git_commit_statuses
      add constraint plane_git_commit_statuses_claim_id_check
      check (claim_id is null or claim_id ~ '^cl[a-z0-9]{32}$');
  end if;
end $$;

-- Webhook receipt outcomes gain the preview lifecycle results and the
-- changed-file routing result. The original inline check is replaced by a
-- named one; an older v2 check is rewritten in place once.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_git_webhook_deliveries_outcome_v2'
       and pg_get_constraintdef(oid) like '%SKIPPED%'
  ) then
    alter table plane_git_webhook_deliveries
      drop constraint if exists plane_git_webhook_deliveries_outcome_v2;
    alter table plane_git_webhook_deliveries
      drop constraint if exists plane_git_webhook_deliveries_outcome_check;
    alter table plane_git_webhook_deliveries
      add constraint plane_git_webhook_deliveries_outcome_v2 check (outcome in (
        'RECEIVED','ENQUEUED','DEDUPLICATED','SKIPPED','IGNORED_EVENT','IGNORED_REF',
        'IGNORED_DELETION','IGNORED_REPOSITORY','IGNORED_BRANCH',
        'PREVIEW_ENQUEUED','PREVIEW_DEDUPLICATED','PREVIEW_AWAITING_APPROVAL',
        'PREVIEW_BLOCKED','PREVIEW_CLOSED','PREVIEW_IGNORED'
      ));
  end if;
end $$;

-- Notifications (B1). A channel is a delivery target owned by one team or,
-- with team_id null, by the operator (global). Webhook, Slack, Discord and Gotify URLs,
-- plus generic webhook signing secrets, are sealed with the plane secrets cipher
-- (`enc:v2:`) like worker secrets.
create table if not exists plane_notification_channels (
  channel_id text primary key,
  team_id text references plane_teams(team_id) on delete cascade,
  kind text not null check (kind in ('webhook','slack','discord','gotify','telegram','ntfy','pushover','lark','mattermost','email')),
  name text not null,
  enabled boolean not null default true,
  url_sealed text,
  secret_sealed text,
  recipients text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((kind = 'webhook' and url_sealed is not null and secret_sealed is not null)
      or (kind in ('slack','discord','gotify','telegram','ntfy','pushover','lark','mattermost') and url_sealed is not null and secret_sealed is null)
      or (kind = 'email' and cardinality(recipients) > 0))
);
do $$
begin
  if not exists (
    select 1 from pg_constraint
      where conname = 'plane_notification_channels_kind_v5'
        and conrelid = 'plane_notification_channels'::regclass
  ) then
    alter table plane_notification_channels
      drop constraint if exists plane_notification_channels_kind_check;
    alter table plane_notification_channels
      drop constraint if exists plane_notification_channels_kind_v2;
    alter table plane_notification_channels
      drop constraint if exists plane_notification_channels_kind_v3;
    alter table plane_notification_channels
      drop constraint if exists plane_notification_channels_kind_v4;
    alter table plane_notification_channels
      add constraint plane_notification_channels_kind_v5
      check (kind in ('webhook','slack','discord','gotify','telegram','ntfy','pushover','lark','mattermost','email'));
  end if;
  if not exists (
    select 1 from pg_constraint
      where conname = 'plane_notification_channels_shape_v5'
        and conrelid = 'plane_notification_channels'::regclass
  ) then
    alter table plane_notification_channels
      drop constraint if exists plane_notification_channels_check;
    alter table plane_notification_channels
      drop constraint if exists plane_notification_channels_shape_v2;
    alter table plane_notification_channels
      drop constraint if exists plane_notification_channels_shape_v3;
    alter table plane_notification_channels
      drop constraint if exists plane_notification_channels_shape_v4;
    alter table plane_notification_channels
      add constraint plane_notification_channels_shape_v5 check (
        (kind = 'webhook' and url_sealed is not null and secret_sealed is not null)
        or (kind in ('slack','discord','gotify','telegram','ntfy','pushover','lark','mattermost') and url_sealed is not null and secret_sealed is null)
        or (kind = 'email' and cardinality(recipients) > 0)
      );
  end if;
end $$;
create index if not exists plane_notification_channels_team
  on plane_notification_channels(team_id);
create table if not exists plane_notification_subscriptions (
  channel_id text not null references plane_notification_channels(channel_id) on delete cascade,
  event_type text not null,
  primary key (channel_id, event_type)
);
create index if not exists plane_notification_subscriptions_event
  on plane_notification_subscriptions(event_type);
-- Delivery outbox. Every row reaches a terminal state (delivered|failed):
-- attempts are bounded, an expired send lease is reclaimed, and a row that
-- cannot be delivered before its deadline is failed by the sweeper.
create table if not exists plane_notification_deliveries (
  id bigserial primary key,
  channel_id text not null references plane_notification_channels(channel_id) on delete cascade,
  team_id text,
  event_type text not null,
  event_id text not null,
  dedupe_key text,
  payload jsonb not null,
  status text not null default 'pending'
    check (status in ('pending','sending','delivered','failed')),
  attempts integer not null default 0,
  max_attempts integer not null default 8,
  next_attempt_at timestamptz not null default now(),
  lease_expires_at timestamptz,
  last_error text,
  last_status_code integer,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  delivered_at timestamptz
);
create unique index if not exists plane_notification_deliveries_dedupe
  on plane_notification_deliveries(channel_id, dedupe_key) where dedupe_key is not null;
create index if not exists plane_notification_deliveries_due
  on plane_notification_deliveries(status, next_attempt_at);
create index if not exists plane_notification_deliveries_channel
  on plane_notification_deliveries(channel_id, created_at desc);

-- D1 transfer (EXPORT/IMPORT) artifact metadata. Byte objects live in the
-- transfer artifact store keyed by artifact id; this table is the
-- digest/size attestation every consumer verifies against. Export rows are
-- bound to their op (cascade); import assets are uploaded before any op
-- exists and bind the op at dispatch, so op_id is nullable.
create table if not exists plane_d1_transfer_artifacts (
  artifact_id text primary key check (artifact_id ~ '^[0-9a-z]{26}$'),
  cell_id text not null,
  team_id text not null,
  database_id text not null,
  direction text not null check (direction in ('export','import')),
  op_id text references plane_cell_ops(id) on delete cascade,
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  bytes bigint not null check (bytes > 0),
  created_at timestamptz not null default now()
);
create index if not exists plane_d1_transfer_artifacts_op
  on plane_d1_transfer_artifacts (op_id);
create index if not exists plane_d1_transfer_artifacts_cell
  on plane_d1_transfer_artifacts (cell_id, created_at);

-- System backup settings (single row, id = 1). A null column falls back to
-- the backup-runner's env default (BACKUP_SCHEDULE_HOURS /
-- BACKUP_RETENTION_COUNT / BACKUP_RETENTION_DAYS), so an untouched install
-- behaves exactly as before this table existed.
create table if not exists plane_backup_settings (
  id smallint primary key default 1 check (id = 1),
  schedule_hours integer check (schedule_hours between 0 and 720),
  retention_count integer check (retention_count between 1 and 1000),
  retention_days integer check (retention_days between 0 and 3650),
  updated_at timestamptz not null default now()
);

-- Container volume backup policy, one per volume. Exactly one cadence:
-- every `interval_hours`, or daily at `daily_at_utc` (hour, UTC). A null
-- destination means "the first enabled backup destination". The scheduler
-- skips deleted/purged volumes, but the policy row stays so its retention
-- keeps pruning the volume's remaining archives.
create table if not exists plane_volume_backup_policies (
  volume_id text primary key references plane_container_volumes(volume_id) on delete cascade,
  enabled boolean not null default true,
  interval_hours integer check (interval_hours between 1 and 720),
  daily_at_utc smallint check (daily_at_utc between 0 and 23),
  stop_container boolean not null default false,
  retention_count integer not null default 7 check (retention_count between 1 and 1000),
  retention_days integer not null default 0 check (retention_days between 0 and 3650),
  destination_id text references plane_backup_destinations(id) on delete set null,
  next_run_at timestamptz,
  updated_at timestamptz not null default now(),
  updated_by text,
  check ((interval_hours is null) <> (daily_at_utc is null))
);
create index if not exists plane_volume_backup_policies_due
  on plane_volume_backup_policies (next_run_at) where enabled;
-- Deploy gate (issue #363): take a backup of this volume before a container
-- deploy and make the deploy wait for it. `before_deploy_mode` chooses every
-- deploy or only deploys whose image major version changes.
alter table plane_volume_backup_policies
  add column if not exists before_deploy boolean not null default false;
alter table plane_volume_backup_policies
  add column if not exists before_deploy_mode text not null default 'always';
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_volume_backup_policies_before_deploy_mode_check'
       and connamespace = current_schema()::regnamespace
  ) then
    alter table plane_volume_backup_policies
      add constraint plane_volume_backup_policies_before_deploy_mode_check
      check (before_deploy_mode in ('always','image-major'));
  end if;
end $$;

-- One container volume backup attempt. Deliberately no foreign key to the
-- volume, container or destination: the encrypted object in S3 is the last
-- copy of a purged volume's data and must stay listed (and prunable) until
-- its own retention expires. Names are denormalised for that display.
create table if not exists plane_volume_backups (
  id text primary key,
  volume_id text not null,
  team_id text not null,
  cluster_id text not null,
  container_id text not null,
  volume_name text not null default '',
  container_name text not null default '',
  op_id text,
  kind text not null check (kind in ('manual','scheduled','pre-deploy','host-change','migration')),
  status text not null default 'PENDING'
    check (status in ('PENDING','RUNNING','UPLOADING','DONE','FAILED','EXPIRED')),
  destination_id text,
  destination_endpoint text,
  destination_bucket text,
  destination_region text,
  object_key text,
  upload_id text,
  upload_completed_at timestamptz,
  bytes bigint check (bytes >= 0),
  sha256 text check (sha256 ~ '^[0-9a-f]{64}$'),
  -- Capture evidence is recorded when the archive is produced, independently
  -- of upload completion. `capture_reported` distinguishes the cell's own
  -- capture interval from the plane's conservative upload-start bound.
  capture_started_at timestamptz,
  capture_finished_at timestamptz,
  capture_consistency text check (capture_consistency in ('offline','crash-consistent')),
  capture_reported boolean not null default false,
  stopped_container boolean,
  error text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  deleted_at timestamptz
);
-- The cell declares bytes/sha256/part-count when it OPENS the multipart
-- upload; complete and the op ack must agree with the declaration, and the
-- completed object is independently measured (HeadObject size/ETag and a
-- streamed SHA-256 over its bytes) before the backup may finish. Without
-- the persisted declaration the cell controlled every value the plane
-- recorded.
alter table plane_volume_backups add column if not exists declared_bytes bigint;
alter table plane_volume_backups add column if not exists declared_sha256 text;
alter table plane_volume_backups add column if not exists declared_parts integer;
-- The upload identity (upload_id/object_key pair) that the independent
-- post-completion verification actually measured. Start clears it, a
-- successful completion records it, and the DONE ack requires it to match the
-- row's current active upload identity so a completion can never certify a
-- different upload.
alter table plane_volume_backups add column if not exists upload_verified_id text;
alter table plane_volume_backups add column if not exists upload_verified_key text;
-- Where the object was actually written (endpoint/bucket/region at upload
-- start). Retention and failed-upload release compare it with the live
-- destination row: a destination re-pointed after the upload must not
-- redirect deletion to a bucket the object was never written to.
alter table plane_volume_backups add column if not exists destination_endpoint text;
alter table plane_volume_backups add column if not exists destination_bucket text;
alter table plane_volume_backups add column if not exists destination_region text;
-- Capture/consistency evidence independent of upload completion (issue #2482).
alter table plane_volume_backups add column if not exists capture_started_at timestamptz;
alter table plane_volume_backups add column if not exists capture_finished_at timestamptz;
alter table plane_volume_backups add column if not exists capture_consistency text;
alter table plane_volume_backups add column if not exists capture_reported boolean not null default false;
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_volume_backups_capture_consistency_check'
       and conrelid = 'plane_volume_backups'::regclass
  ) then
    alter table plane_volume_backups add constraint plane_volume_backups_capture_consistency_check
      check (capture_consistency is null or capture_consistency in ('offline','crash-consistent'));
  end if;
end $$;
-- Protected restore points (issue #363): retention never deletes a protected
-- backup, and protecting/unprotecting is audited. `protected_by` is the
-- audit actor string captured at the time of the change.
alter table plane_volume_backups
  add column if not exists protected boolean not null default false;
alter table plane_volume_backups add column if not exists protected_at timestamptz;
alter table plane_volume_backups add column if not exists protected_by text;
-- Failed-upload release sweeps claim a bounded batch and rotate through
-- rows whose S3 cleanup keeps failing. The attempt marker orders the next
-- sweep (never-attempted first, then least recently attempted); the claim
-- marker fences concurrent sweeps off a batch already in flight and doubles
-- as a crash lease.
alter table plane_volume_backups
  add column if not exists upload_release_attempted_at timestamptz;
alter table plane_volume_backups
  add column if not exists upload_release_claimed_at timestamptz;
-- The original table shipped with manual/scheduled only; widen the check
-- in place so existing installs accept pre-deploy and host-change backups on
-- next boot. Skip the drop/rebuild when the current definition already
-- includes the newest value (the fresh-install inline constraint does), so a
-- normal boot does not take an ACCESS EXCLUSIVE lock and table scan for
-- nothing.
do $$
begin
  if exists (
    select 1 from pg_constraint
     where conname = 'plane_volume_backups_kind_check'
       and connamespace = current_schema()::regnamespace
       and pg_get_constraintdef(oid) not like '%migration%'
  ) then
    alter table plane_volume_backups drop constraint plane_volume_backups_kind_check;
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_volume_backups_kind_check'
       and connamespace = current_schema()::regnamespace
  ) then
    alter table plane_volume_backups add constraint plane_volume_backups_kind_check
      check (kind in ('manual','scheduled','pre-deploy','host-change','migration'));
  end if;
end $$;
create index if not exists plane_volume_backups_protected
  on plane_volume_backups (volume_id) where protected;
create index if not exists plane_volume_backups_volume
  on plane_volume_backups (volume_id, created_at desc);
-- History keyset pagination orders by the full (created_at, id) tuple.
create index if not exists plane_volume_backups_history
  on plane_volume_backups (volume_id, created_at desc, id desc);
create unique index if not exists plane_volume_backups_op
  on plane_volume_backups (op_id) where op_id is not null;
create unique index if not exists plane_volume_backups_one_active
  on plane_volume_backups (volume_id)
  where status in ('PENDING','RUNNING','UPLOADING');
create index if not exists plane_volume_backups_failed_upload
  on plane_volume_backups (upload_release_attempted_at nulls first, finished_at nulls first, id)
  where upload_id is not null and status in ('FAILED','EXPIRED');

-- Staged, cell-executed volume restores. The plane stores immutable object
-- identity and validation evidence, never a presigned URL or decryption secret.
-- Prepare and apply are separate ops so prepare can validate staging without
-- any write authority over the target volume; apply exists only after an
-- explicit management-API confirmation.
create table if not exists plane_volume_restores (
  id text primary key,
  backup_id text not null,
  volume_id text not null,
  team_id text not null,
  source_cell_id text not null,
  target_cell_id text not null,
  container_id text not null,
  volume_name text not null default '',
  container_name text not null default '',
  destination_id text,
  object_key text not null,
  bytes bigint not null check (bytes >= 0),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  payload_kind text not null,
  validation text not null,
  apply_mode text not null check (apply_mode in ('swap-existing','require-empty')),
  recipient_public_key text not null check (recipient_public_key ~ '^age1[02-9ac-hj-np-z]{58}$'),
  pre_restore_grace_days integer not null default 7 check (pre_restore_grace_days between 1 and 30),
  status text not null default 'PREPARE_PENDING' check (status in (
    'PREPARE_PENDING','PREPARING','READY','APPLY_PENDING','APPLYING','DONE','FAILED','EXPIRED'
  )),
  -- Not foreign keys: terminal cell ops are pruned, while a restore row is the
  -- durable operator/audit history of what was staged or applied.
  prepare_op_id text not null,
  apply_op_id text,
  stage_id text,
  prepare_result jsonb,
  apply_result jsonb,
  confirmed_by text,
  confirmed_at timestamptz,
  error text,
  -- Set only for migration-owned restores. The migration data-move executor
  -- adopts this row after a crash instead of minting a second prepare/apply.
  migration_id text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  prepared_at timestamptz,
  apply_started_at timestamptz,
  finished_at timestamptz
);
alter table plane_volume_restores add column if not exists migration_id text;
create index if not exists plane_volume_restores_migration
  on plane_volume_restores(migration_id) where migration_id is not null;
create index if not exists plane_volume_restores_volume on plane_volume_restores(volume_id, created_at desc);
create index if not exists plane_volume_restores_backup on plane_volume_restores(backup_id);
create unique index if not exists plane_volume_restores_prepare_op on plane_volume_restores(prepare_op_id);
create unique index if not exists plane_volume_restores_apply_op
  on plane_volume_restores(apply_op_id) where apply_op_id is not null;
-- Staged content is exclusive: one active restore per volume, and one active
-- destructive apply per container. Database uniqueness is the race authority;
-- a refused duplicate never depends on application-side timing.
create unique index if not exists plane_volume_restores_active_volume
  on plane_volume_restores(volume_id)
  where status in ('PREPARE_PENDING','PREPARING','READY','APPLY_PENDING','APPLYING');
create unique index if not exists plane_volume_restores_apply_container
  on plane_volume_restores(container_id)
  where status in ('APPLY_PENDING','APPLYING');

-- Per-hostname traffic analytics (issue #355). The cell counts completed
-- requests in memory and pushes minute snapshots; a retry re-sends the same
-- snapshot, so every table is written with an upsert/replace keyed by the
-- bucket. Totals are per `(cell, host, minute)`; the child tables carry the
-- optional dimensions. Visitor rows are salted hashes computed by the cell
-- and are never linkable across UTC days (the salt rotates daily and is not
-- persisted). Raw IP addresses never reach the plane.
create table if not exists plane_traffic_minute (
  cell_id text not null,
  hostname text not null,
  bucket timestamptz not null,
  requests bigint not null default 0 check (requests >= 0),
  bytes_in bigint not null default 0 check (bytes_in >= 0),
  bytes_out bigint not null default 0 check (bytes_out >= 0),
  status_1xx bigint not null default 0 check (status_1xx >= 0),
  status_2xx bigint not null default 0 check (status_2xx >= 0),
  status_3xx bigint not null default 0 check (status_3xx >= 0),
  status_4xx bigint not null default 0 check (status_4xx >= 0),
  status_5xx bigint not null default 0 check (status_5xx >= 0),
  method_get bigint not null default 0 check (method_get >= 0),
  method_head bigint not null default 0 check (method_head >= 0),
  method_post bigint not null default 0 check (method_post >= 0),
  method_put bigint not null default 0 check (method_put >= 0),
  method_patch bigint not null default 0 check (method_patch >= 0),
  method_delete bigint not null default 0 check (method_delete >= 0),
  method_options bigint not null default 0 check (method_options >= 0),
  method_other bigint not null default 0 check (method_other >= 0),
  visitors bigint not null default 0 check (visitors >= 0),
  approximate boolean not null default false,
  received_at timestamptz not null default now(),
  primary key (cell_id, hostname, bucket)
);
create index if not exists plane_traffic_minute_bucket
  on plane_traffic_minute (bucket);
create index if not exists plane_traffic_minute_host_bucket
  on plane_traffic_minute (hostname, bucket);

-- Top-path dimension. `path` is normalized by the cell (ids folded, query
-- strings dropped) and is reported as `other` after the per-window
-- cardinality cap is exceeded. Rows are deleted when a project opts out, as
-- well as by retention.
create table if not exists plane_traffic_path_minute (
  cell_id text not null,
  hostname text not null,
  bucket timestamptz not null,
  path text not null check (length(path) between 1 and 512),
  requests bigint not null default 0 check (requests >= 0),
  bytes_out bigint not null default 0 check (bytes_out >= 0),
  primary key (cell_id, hostname, bucket, path),
  foreign key (cell_id, hostname, bucket)
    references plane_traffic_minute (cell_id, hostname, bucket) on delete cascade
);
create index if not exists plane_traffic_path_minute_host_bucket
  on plane_traffic_path_minute (hostname, bucket);

create table if not exists plane_traffic_country_minute (
  cell_id text not null,
  hostname text not null,
  bucket timestamptz not null,
  country text not null check (country = 'unknown' or country ~ '^[A-Z]{2}$'),
  requests bigint not null default 0 check (requests >= 0),
  primary key (cell_id, hostname, bucket, country),
  foreign key (cell_id, hostname, bucket)
    references plane_traffic_minute (cell_id, hostname, bucket) on delete cascade
);
create index if not exists plane_traffic_country_minute_host_bucket
  on plane_traffic_country_minute (hostname, bucket);

-- One row per distinct visitor hash in a host-minute. The value is a
-- salted digest, not an address; the same visitor gets a different hash on
-- the next UTC day.
create table if not exists plane_traffic_visitor_minute (
  cell_id text not null,
  hostname text not null,
  bucket timestamptz not null,
  visitor_hash text not null check (visitor_hash ~ '^[0-9a-f]{1,32}$'),
  primary key (cell_id, hostname, bucket, visitor_hash),
  foreign key (cell_id, hostname, bucket)
    references plane_traffic_minute (cell_id, hostname, bucket) on delete cascade
);
create index if not exists plane_traffic_visitor_minute_host_bucket
  on plane_traffic_visitor_minute (hostname, bucket);

-- Host-days with newly ingested minute rows that the daily rollup has not yet
-- absorbed. Ingest writes the marker in the same transaction as the bucket;
-- the rollup deletes it before reaggregating in the same transaction, so a
-- concurrent ingest either joins that rollup or leaves a marker for the next.
create table if not exists plane_traffic_rollup_dirty (
  cell_id text not null,
  hostname text not null,
  day date not null,
  claim_id text not null references plane_hostnames(id) on delete cascade,
  primary key (cell_id, hostname, day)
);
create index if not exists plane_traffic_rollup_dirty_day
  on plane_traffic_rollup_dirty (day);

-- Daily rollups. They are overwritten from the complete minute buckets of a
-- finished UTC day, so re-running a collection never adds to an existing
-- value. `visitors` stays the exact distinct count for that host-day; the
-- daily salt means a visitor returning on another day is a different
-- visitor by design. Minute rows outlive the rollup window long enough for
-- the sweep to finish before retention prunes them.
create table if not exists plane_traffic_day (
  cell_id text not null,
  hostname text not null,
  day date not null,
  requests bigint not null default 0 check (requests >= 0),
  bytes_in bigint not null default 0 check (bytes_in >= 0),
  bytes_out bigint not null default 0 check (bytes_out >= 0),
  status_1xx bigint not null default 0 check (status_1xx >= 0),
  status_2xx bigint not null default 0 check (status_2xx >= 0),
  status_3xx bigint not null default 0 check (status_3xx >= 0),
  status_4xx bigint not null default 0 check (status_4xx >= 0),
  status_5xx bigint not null default 0 check (status_5xx >= 0),
  method_get bigint not null default 0 check (method_get >= 0),
  method_head bigint not null default 0 check (method_head >= 0),
  method_post bigint not null default 0 check (method_post >= 0),
  method_put bigint not null default 0 check (method_put >= 0),
  method_patch bigint not null default 0 check (method_patch >= 0),
  method_delete bigint not null default 0 check (method_delete >= 0),
  method_options bigint not null default 0 check (method_options >= 0),
  method_other bigint not null default 0 check (method_other >= 0),
  visitors bigint not null default 0 check (visitors >= 0),
  approximate boolean not null default false,
  primary key (cell_id, hostname, day)
);
create index if not exists plane_traffic_day_host_day
  on plane_traffic_day (hostname, day);

create table if not exists plane_traffic_path_day (
  cell_id text not null,
  hostname text not null,
  day date not null,
  path text not null check (length(path) between 1 and 512),
  requests bigint not null default 0 check (requests >= 0),
  bytes_out bigint not null default 0 check (bytes_out >= 0),
  primary key (cell_id, hostname, day, path)
);
create index if not exists plane_traffic_path_day_host_day
  on plane_traffic_path_day (hostname, day);

create table if not exists plane_traffic_country_day (
  cell_id text not null,
  hostname text not null,
  day date not null,
  country text not null check (country = 'unknown' or country ~ '^[A-Z]{2}$'),
  requests bigint not null default 0 check (requests >= 0),
  primary key (cell_id, hostname, day, country)
);
create index if not exists plane_traffic_country_day_host_day
  on plane_traffic_country_day (hostname, day);

alter table plane_traffic_minute add column if not exists claim_id text;
alter table plane_traffic_day add column if not exists claim_id text;
alter table plane_traffic_path_day add column if not exists claim_id text;
alter table plane_traffic_country_day add column if not exists claim_id text;

do $$
begin
  if exists (
    select 1 from information_schema.columns
     where table_schema = current_schema() and table_name = 'plane_traffic_minute'
       and column_name = 'claim_id' and is_nullable = 'YES'
  ) then
    update plane_traffic_minute m
       set claim_id = h.id
      from plane_hostnames h
     where m.claim_id is null
       and h.hostname = m.hostname
       and not exists (
         select 1 from plane_hostnames other
          where other.hostname = m.hostname and other.id <> h.id
       )
       and (
         (
           h.kind <> 'CUSTOM'
           and not exists (
             select 1 from plane_hostname_releases r where r.hostname = m.hostname
           )
         )
         or (h.verified_at is not null and m.bucket >= h.verified_at)
       );
    delete from plane_traffic_minute where claim_id is null;
    alter table plane_traffic_minute alter column claim_id set not null;
  end if;

  if exists (
    select 1 from information_schema.columns
     where table_schema = current_schema() and table_name = 'plane_traffic_day'
       and column_name = 'claim_id' and is_nullable = 'YES'
  ) then
    update plane_traffic_day d
       set claim_id = h.id
      from plane_hostnames h
     where d.claim_id is null
       and h.hostname = d.hostname
       and not exists (
         select 1 from plane_hostnames other
          where other.hostname = d.hostname and other.id <> h.id
       )
       and (
         (
           h.kind <> 'CUSTOM'
           and not exists (
             select 1 from plane_hostname_releases r where r.hostname = d.hostname
           )
         )
         or (
           h.verified_at is not null
           and (d.day::timestamp at time zone 'UTC') >= h.verified_at
         )
       );
    delete from plane_traffic_day where claim_id is null;
    alter table plane_traffic_day alter column claim_id set not null;
  end if;

  if exists (
    select 1 from information_schema.columns
     where table_schema = current_schema() and table_name = 'plane_traffic_path_day'
       and column_name = 'claim_id' and is_nullable = 'YES'
  ) then
    update plane_traffic_path_day p
       set claim_id = h.id
      from plane_hostnames h
     where p.claim_id is null
       and h.hostname = p.hostname
       and not exists (
         select 1 from plane_hostnames other
          where other.hostname = p.hostname and other.id <> h.id
       )
       and (
         (
           h.kind <> 'CUSTOM'
           and not exists (
             select 1 from plane_hostname_releases r where r.hostname = p.hostname
           )
         )
         or (
           h.verified_at is not null
           and (p.day::timestamp at time zone 'UTC') >= h.verified_at
         )
       );
    delete from plane_traffic_path_day where claim_id is null;
    alter table plane_traffic_path_day alter column claim_id set not null;
  end if;

  if exists (
    select 1 from information_schema.columns
     where table_schema = current_schema() and table_name = 'plane_traffic_country_day'
       and column_name = 'claim_id' and is_nullable = 'YES'
  ) then
    update plane_traffic_country_day c
       set claim_id = h.id
      from plane_hostnames h
     where c.claim_id is null
       and h.hostname = c.hostname
       and not exists (
         select 1 from plane_hostnames other
          where other.hostname = c.hostname and other.id <> h.id
       )
       and (
         (
           h.kind <> 'CUSTOM'
           and not exists (
             select 1 from plane_hostname_releases r where r.hostname = c.hostname
           )
         )
         or (
           h.verified_at is not null
           and (c.day::timestamp at time zone 'UTC') >= h.verified_at
         )
       );
    delete from plane_traffic_country_day where claim_id is null;
    alter table plane_traffic_country_day alter column claim_id set not null;
  end if;

  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_traffic_minute_claim_fk'
       and connamespace = current_schema()::regnamespace
  ) then
    alter table plane_traffic_minute
      add constraint plane_traffic_minute_claim_fk
      foreign key (claim_id) references plane_hostnames(id) on delete cascade;
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_traffic_day_claim_fk'
       and connamespace = current_schema()::regnamespace
  ) then
    alter table plane_traffic_day
      add constraint plane_traffic_day_claim_fk
      foreign key (claim_id) references plane_hostnames(id) on delete cascade;
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_traffic_path_day_claim_fk'
       and connamespace = current_schema()::regnamespace
  ) then
    alter table plane_traffic_path_day
      add constraint plane_traffic_path_day_claim_fk
      foreign key (claim_id) references plane_hostnames(id) on delete cascade;
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_traffic_country_day_claim_fk'
       and connamespace = current_schema()::regnamespace
  ) then
    alter table plane_traffic_country_day
      add constraint plane_traffic_country_day_claim_fk
      foreign key (claim_id) references plane_hostnames(id) on delete cascade;
  end if;
end $$;

create index if not exists plane_traffic_minute_claim
  on plane_traffic_minute (claim_id);
create index if not exists plane_traffic_day_claim
  on plane_traffic_day (claim_id);
create index if not exists plane_traffic_path_day_claim
  on plane_traffic_path_day (claim_id);
create index if not exists plane_traffic_country_day_claim
  on plane_traffic_country_day (claim_id);

-- Top Paths is on by default and set per project. A missing row means "on".
-- While a project is off its path dimension is not stored, and turning it off
-- deletes the project's stored path rows instead of merely hiding them.
create table if not exists plane_traffic_settings (
  project_id text primary key references plane_projects(project_id) on delete cascade,
  top_paths_enabled boolean not null default true,
  updated_at timestamptz not null default now()
);
alter table plane_traffic_settings alter column top_paths_enabled set default true;
-- Step-up policy (2FA step-up design, #374). One row; absent means the
-- Recommended preset. `actions` maps catalog action ids to modes; ids missing
-- from it take their Recommended mode, unknown ids are ignored.
create table if not exists plane_step_up_policy (
  id smallint primary key default 1 check (id = 1),
  require_enrollment text not null default 'off'
    check (require_enrollment in ('off','admin','everyone')),
  sign_in_required boolean not null default true,
  grace_minutes integer not null default 5 check (grace_minutes between 1 and 60),
  member_bearer_allowed boolean not null default false,
  actions jsonb not null default '{}'::jsonb check (jsonb_typeof(actions) = 'object'),
  updated_at timestamptz not null default now(),
  updated_by text
);
-- Single-use step-up tokens for actions in `always` mode. Only the SHA-256 is
-- stored; each token is bound to one console session, catalog action and
-- resource path, lives two minutes and is deleted when a request presents it.
create table if not exists plane_step_up_tokens (
  token_hash text primary key,
  session_id_hash text not null,
  action text not null,
  resource text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index if not exists plane_step_up_tokens_expiry
  on plane_step_up_tokens(expires_at);

-- Signed release-advisory feed. A single row keeps the last accepted signed
-- envelope and therefore the highest revision seen; the plane re-verifies the
-- signature and freshness on every read instead of trusting a parsed cache.
create table if not exists plane_advisory_feed_state (
  id smallint primary key default 1 check (id = 1),
  revision bigint not null check (revision > 0),
  payload_digest text
    constraint plane_advisory_feed_state_payload_digest_shape
    check (payload_digest is null or payload_digest ~ '^[0-9a-f]{64}$'),
  envelope jsonb not null,
  issued_at timestamptz not null,
  expires_at timestamptz not null,
  fetched_at timestamptz not null default now()
);
alter table plane_advisory_feed_state add column if not exists payload_digest text;
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'plane_advisory_feed_state_payload_digest_shape'
      and connamespace = current_schema()::regnamespace
  ) then
    alter table plane_advisory_feed_state
      add constraint plane_advisory_feed_state_payload_digest_shape
      check (payload_digest is null or payload_digest ~ '^[0-9a-f]{64}$');
  end if;
end $$;

-- Per-administrator advisory acknowledgement. Dismissal is intentionally
-- scoped to the acting principal: one operator hiding a banner must not hide
-- the same security notice from everyone else.
create table if not exists plane_advisory_dismissals (
  actor text not null check (length(actor) between 1 and 200),
  advisory_id text not null check (advisory_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  dismissed_at timestamptz not null default now(),
  primary key (actor, advisory_id)
);

-- Mediated read-only container exec operations. The command is fixed-template
-- metadata for audit/history; `result` is copied from the verified terminal
-- cell op so team readback does not depend on the op payload. Rows share the
-- op's lifetime: op_id cascades, so op retention deletes the exec row and its
-- result together with the op. Output may contain sensitive application data,
-- just like container logs.
create table if not exists plane_container_execs (
  id text primary key,
  op_id text not null references plane_cell_ops(id) on delete cascade,
  team_id text not null,
  cluster_id text not null,
  container_id text not null,
  container_name text not null default '',
  command jsonb not null,
  replica smallint check (replica between 0 and 7),
  timeout_ms integer not null check (timeout_ms between 1000 and 120000),
  status text not null default 'PENDING'
    check (status in ('PENDING','RUNNING','DONE','FAILED','EXPIRED')),
  result jsonb,
  error text,
  created_by text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);
create unique index if not exists plane_container_execs_op
  on plane_container_execs (op_id);
create index if not exists plane_container_execs_container
  on plane_container_execs (container_id, created_at desc);
create index if not exists plane_container_execs_active_cell
  on plane_container_execs (cluster_id) where status in ('PENDING','RUNNING');

-- Cell snapshot rebuilds (planeCellView) run under the plane_cells row lock
-- on every publish and renewal. The active-worker projection filters
-- plane_workers by cluster_id, which no existing key led with, and the
-- per-cell hostname lookup filters plane_hostnames by worker_id, which only
-- led the (hostname, worker_id) unique key. These indexes keep both lookups
-- off sequential scans; the hostname index is deliberately not partial so it
-- also serves the ON DELETE CASCADE from plane_workers and the other
-- worker_id lookups, not only the VERIFIED/route_enabled projection.
create index if not exists plane_workers_cluster
  on plane_workers (cluster_id) where runtime='OF' and status='ACTIVE';
create index if not exists plane_hostnames_worker
  on plane_hostnames (worker_id);

-- GitHub Apps created or connected through the console. The private key,
-- webhook secret and OAuth client secret are sealed with PLANE_SECRETS_KEY
-- and are never returned by an API. `credential_source=LEGACY` is written only
-- by the one-time import of the pre-console installer credentials; those rows
-- may keep NULL sealed values while the installation's external secret
-- references remain the fallback. `app_id` is the stable GitHub App id.
create table if not exists plane_github_apps (
  app_id text primary key check (app_id ~ '^[0-9]{1,39}$'),
  slug text check (slug is null or slug ~ '^[A-Za-z0-9][A-Za-z0-9-]{0,99}$'),
  owner_login text check (owner_login is null or length(owner_login) between 1 and 100),
  owner_type text check (owner_type is null or owner_type in ('User','Organization')),
  credential_source text not null default 'CONNECTED'
    check (credential_source in ('MANIFEST','CONNECTED','LEGACY')),
  status text not null default 'ACTIVE' check (status in ('ACTIVE','REMOVED')),
  private_key_enc text,
  webhook_secret_enc text,
  client_id text check (client_id is null or length(client_id) between 1 and 255),
  client_secret_enc text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (
    (credential_source = 'LEGACY')
    or (private_key_enc is not null and webhook_secret_enc is not null)
  )
);
create index if not exists plane_github_apps_status
  on plane_github_apps (status);

-- Single-use state values for the GitHub App manifest and installation
-- callbacks. Only the SHA-256 of the state is stored; `bound_to` is the admin
-- session (or the master credential) that started the flow, so a state value
-- leaked to another principal cannot be redeemed. A state lives at most ten
-- minutes and is consumed exactly once.
create table if not exists plane_github_app_states (
  state_hash text primary key check (state_hash ~ '^[0-9a-f]{64}$'),
  purpose text not null check (purpose in ('manifest','install')),
  bound_to text not null check (length(bound_to) between 1 and 200),
  app_id text check (app_id is null or app_id ~ '^[0-9]{1,39}$'),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists plane_github_app_states_expiry
  on plane_github_app_states (expires_at);

-- Console-managed installations carry their credentials through
-- plane_github_apps, so the external secret references become optional. The
-- legacy single-credential-tuple checks are replaced by one nullable pair
-- check; the upsert still enforces the old tuple rule when references are
-- supplied. `app_id` stays a logical reference rather than a foreign key: a
-- legacy installation can exist before the one-time import creates its App
-- row, and PostgreSQL cannot defer that upgrade relationship.
alter table plane_github_installations
  alter column private_key_secret_ref drop not null;
alter table plane_github_installations
  alter column webhook_secret_ref drop not null;
do $$
declare
  constraint_name text;
begin
  for constraint_name in
    select conname
      from pg_constraint
     where conrelid = 'plane_github_installations'::regclass
       and contype = 'c'
       and conname <> 'plane_github_installations_secret_refs_check'
       and pg_get_constraintdef(oid) like '%private_key_secret_ref%'
  loop
    execute format(
      'alter table plane_github_installations drop constraint %I',
      constraint_name
    );
  end loop;
end $$;
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'plane_github_installations_secret_refs_check'
  ) then
    alter table plane_github_installations
      add constraint plane_github_installations_secret_refs_check check (
        (private_key_secret_ref is null and webhook_secret_ref is null)
        or (
          private_key_secret_ref is not null
          and webhook_secret_ref is not null
          and length(private_key_secret_ref) <= 518
          and (
            private_key_secret_ref ~ '^file:/[^[:space:]]+$'
            or private_key_secret_ref ~ '^env-file:[A-Z][A-Z0-9_]{0,127}$'
          )
          and length(webhook_secret_ref) <= 518
          and (
            webhook_secret_ref ~ '^file:/[^[:space:]]+$'
            or webhook_secret_ref ~ '^env-file:[A-Z][A-Z0-9_]{0,127}$'
          )
        )
      );
  end if;
end $$;
create index if not exists plane_github_installations_app
  on plane_github_installations (app_id);

-- Upgrade the earlier single-row revision shape (id, version). The counters
-- only identify cached route-index snapshots and the epoch below rotates at
-- every boot, so dropping the old row and starting the per-table counters
-- afresh is safe; routers refetch once.
do $$
begin
  if exists (select 1 from information_schema.columns
              where table_schema = current_schema()
                and table_name = 'plane_route_index_state'
                and column_name = 'id') then
    drop table plane_route_index_state;
  end if;
end
$$;

-- One counter row per route-input table. Statement-level writers to different
-- tables (hostnames vs endpoints vs previews) bump different rows, so the
-- route-index revision no longer funnels every concurrent multi-table write
-- through one hot row. A single statement still bumps exactly one counter.
create table if not exists plane_route_index_state (
  source text primary key,
  version bigint not null default 0 check (version >= 0)
);
insert into plane_route_index_state (source, version) values
  ('plane_cell_endpoints', 1),
  ('plane_cells', 1),
  ('plane_containers', 1),
  ('plane_git_previews', 1),
  ('plane_hostnames', 1),
  ('plane_workers', 1)
on conflict (source) do nothing;

-- Restore-safe database epoch. A logical restore rewinds the counters above
-- (and this row) to the values they had when the dump was taken, so a
-- post-restore counter can climb back through a value that was already served
-- with different content. The epoch is a random identifier that the plane
-- rotates at every boot, so an ETag can never repeat across a restore even
-- when every counter does.
create table if not exists plane_route_index_epoch (
  id smallint primary key default 1 check (id = 1),
  epoch uuid not null default gen_random_uuid(),
  rotated_at timestamptz not null default now()
);
insert into plane_route_index_epoch (id) values (1)
on conflict (id) do nothing;

create or replace function plane_route_index_touch() returns trigger
language plpgsql as $$
begin
  insert into plane_route_index_state (source, version) values (tg_table_name, 1)
  on conflict (source) do update
    set version = plane_route_index_state.version + 1;
  return null;
end
$$;

drop trigger if exists plane_route_index_endpoints_write on plane_cell_endpoints;
create trigger plane_route_index_endpoints_write after insert or delete on plane_cell_endpoints
  for each statement execute function plane_route_index_touch();
drop trigger if exists plane_route_index_endpoints_update on plane_cell_endpoints;
create trigger plane_route_index_endpoints_update
  after update of cell_id, endpoints, updated_at on plane_cell_endpoints
  for each statement execute function plane_route_index_touch();

drop trigger if exists plane_route_index_cells_write on plane_cells;
create trigger plane_route_index_cells_write after insert or delete on plane_cells
  for each statement execute function plane_route_index_touch();
drop trigger if exists plane_route_index_cells_update on plane_cells;
create trigger plane_route_index_cells_update after update of cell_id on plane_cells
  for each statement execute function plane_route_index_touch();

drop trigger if exists plane_route_index_hostnames_write on plane_hostnames;
create trigger plane_route_index_hostnames_write after insert or delete on plane_hostnames
  for each statement execute function plane_route_index_touch();
drop trigger if exists plane_route_index_hostnames_update on plane_hostnames;
create trigger plane_route_index_hostnames_update
  after update of hostname, worker_id, container_id, status, route_enabled on plane_hostnames
  for each statement execute function plane_route_index_touch();

drop trigger if exists plane_route_index_workers_write on plane_workers;
create trigger plane_route_index_workers_write after insert or delete on plane_workers
  for each statement execute function plane_route_index_touch();
drop trigger if exists plane_route_index_workers_update on plane_workers;
create trigger plane_route_index_workers_update after update of id, cluster_id on plane_workers
  for each statement execute function plane_route_index_touch();

drop trigger if exists plane_route_index_containers_write on plane_containers;
create trigger plane_route_index_containers_write after insert or delete on plane_containers
  for each statement execute function plane_route_index_touch();
drop trigger if exists plane_route_index_containers_update on plane_containers;
create trigger plane_route_index_containers_update
  after update of container_id, cluster_id, deleted_at on plane_containers
  for each statement execute function plane_route_index_touch();

drop trigger if exists plane_route_index_git_previews_write on plane_git_previews;
create trigger plane_route_index_git_previews_write after insert or delete on plane_git_previews
  for each statement execute function plane_route_index_touch();
drop trigger if exists plane_route_index_git_previews_update on plane_git_previews;
create trigger plane_route_index_git_previews_update
  after update of worker_id, preview_container_id, access_mode, access_token_sha256, status
  on plane_git_previews
  for each statement execute function plane_route_index_touch();

drop trigger if exists plane_route_index_version_previews_write on plane_version_previews;
create trigger plane_route_index_version_previews_write after insert or delete on plane_version_previews
  for each statement execute function plane_route_index_touch();
drop trigger if exists plane_route_index_version_previews_update on plane_version_previews;
create trigger plane_route_index_version_previews_update
  after update of preview_worker_id, access_mode, access_token_sha256, status
  on plane_version_previews
  for each statement execute function plane_route_index_touch();

create table if not exists plane_runtime_settings (
  name text primary key,
  revision integer not null check (revision > 0),
  payload text not null
);

-- Opaque per-extension configuration values. `value` is the ASCII enc:v2
-- envelope stored in bytea so arbitrary plaintext bytes survive without a
-- UTF-8 round trip; the secret cipher additionally binds the ciphertext to
-- the composite (extension_id, key) row coordinates. Values are write-only
-- over the product API: reads expose metadata, never this column.
create table if not exists plane_extension_configs (
  extension_id text not null,
  key text not null,
  value bytea not null check (substring(value from 1 for 7) = 'enc:v2:'::bytea),
  size_bytes integer not null check (size_bytes >= 0 and size_bytes <= 65536),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  content_type text not null,
  revision integer not null check (revision > 0),
  updated_by text not null,
  updated_at timestamptz not null default now(),
  primary key (extension_id, key)
);

-- Persisted operator overrides for the control-plane feature registry. The
-- composite scope key carries installation-wide and team-scoped rows without
-- migrating rows or relaxing the primary key.
create table if not exists plane_feature_overrides (
  scope text not null,
  scope_id text not null,
  feature_id text not null,
  enabled boolean not null,
  revision integer not null check (revision > 0),
  updated_by text not null,
  updated_at timestamptz not null default now(),
  primary key (scope, scope_id, feature_id)
);

-- One-way markers for feature state imported from deployment configuration.
-- The marker prevents a replica that boots after the import row exists from
-- applying the legacy environment again.
create table if not exists plane_feature_imports (
  id text primary key,
  imported_at timestamptz not null default now()
);

-- Existing installations created these prefix checks inline (with PostgreSQL's
-- automatic constraint names) when the format was v1. Replace those constraints
-- with named v2 constraints. NOT VALID avoids scanning still-unmigrated rows at
-- schema time; the boot secrets migration validates them after resealing. New
-- and updated rows are nevertheless checked immediately.
alter table plane_git_connections drop constraint if exists plane_git_connections_access_token_check;
alter table plane_git_connections drop constraint if exists plane_git_connections_webhook_secret_check;
alter table plane_git_preview_settings drop constraint if exists plane_git_preview_settings_environment_check;
alter table plane_git_previews drop constraint if exists plane_git_previews_access_token_check;
alter table plane_version_previews drop constraint if exists plane_version_previews_access_token_check;
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'plane_git_connections_access_token_sealed_v2'
  ) then
    alter table plane_git_connections
      add constraint plane_git_connections_access_token_sealed_v2
      check (access_token like 'enc:v2:%') not valid;
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_git_connections_webhook_secret_sealed_v2'
  ) then
    alter table plane_git_connections
      add constraint plane_git_connections_webhook_secret_sealed_v2
      check (webhook_secret like 'enc:v2:%') not valid;
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_git_preview_settings_environment_sealed_v2'
  ) then
    alter table plane_git_preview_settings
      add constraint plane_git_preview_settings_environment_sealed_v2
      check (environment is null or environment like 'enc:v2:%') not valid;
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_git_previews_access_token_sealed_v2'
  ) then
    alter table plane_git_previews
      add constraint plane_git_previews_access_token_sealed_v2
      check (access_token is null or access_token like 'enc:v2:%') not valid;
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'plane_version_previews_access_token_sealed_v2'
  ) then
    alter table plane_version_previews
      add constraint plane_version_previews_access_token_sealed_v2
      check (access_token is null or access_token like 'enc:v2:%') not valid;
  end if;
end $$;

-- Completed at-rest secret format migrations. The row for version 2 is
-- written only after every inventoried v1/plaintext value has been resealed
-- under its row/column AAD, so normal reads never need a legacy fallback.
create table if not exists plane_secret_cipher_migrations (
  version integer primary key,
  completed_at timestamptz not null default now()
);

-- Singleton platform CA for verified public PostgreSQL template endpoints.
-- private_key is encrypted with the plane secrets cipher; certificate_pem is
-- public and is served as the downloadable client CA bundle.
create table if not exists plane_postgres_tls_ca (
  id text primary key,
  certificate_pem text not null,
  private_key text not null,
  not_before timestamptz not null,
  not_after timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

update plane_versions v
set status='SUPERSEDED'
from plane_workers w
where v.worker_id=w.id
  and v.status='ACTIVE'
  and w.active_version_id is distinct from v.version_id;

create table if not exists plane_cloudflare_tokens (
  id text primary key,
  team_id text not null references plane_teams(team_id) on delete cascade,
  name text not null,
  sealed text not null,
  created_at timestamptz not null default now(),
  unique(team_id, name)
);

create table if not exists plane_edge_security (
  team_id text primary key references plane_teams(team_id) on delete cascade,
  revision integer not null,
  policy jsonb not null
);
-- Hourly edge decisions, independent of the bounded event sample feed.
create table if not exists plane_security_counts (
  team_id text not null references plane_teams(team_id) on delete cascade,
  bucket timestamptz not null,
  resource text not null,
  host text not null,
  rule_id text not null,
  country text not null,
  asn bigint not null,
  action text not null,
  simulate boolean not null,
  hits bigint not null,
  primary key(team_id,bucket,resource,host,rule_id,country,asn,action,simulate)
);
create index if not exists plane_security_counts_expiry on plane_security_counts(bucket);
create table if not exists plane_security_events (
  team_id text not null references plane_teams(team_id) on delete cascade,
  observed_at timestamptz not null default now(),
  sample jsonb not null
);
create index if not exists plane_security_events_expiry on plane_security_events(observed_at);
create index if not exists plane_security_events_recent on plane_security_events(team_id, observed_at desc);

-- Upgrade migration for hooks issued before target deletion revoked them.
-- The row is retained for audit, but no bearer URL may remain live when its
-- worker incarnation is gone or its container incarnation is soft-deleted.
-- This stays idempotent rather than using a one-shot marker: rows written by
-- a pre-fix binary during a rolling upgrade are caught by a later boot.
update plane_deploy_hooks h
   set revoked_at=now()
 where h.revoked_at is null
   and (
     (h.target_kind='worker' and not exists (
       select 1 from plane_workers w where w.id=h.target_id
     ))
     or
     (h.target_kind='app' and not exists (
       select 1 from plane_containers c
        where c.container_id=h.target_id and c.deleted_at is null
     ))
   );

-- Render-inputs cache invalidation watermark. Every table whose rows feed
-- GET /api/internal/clusters/:clusterId/of/render-inputs has a trigger that
-- advances the owning cell's version here: plane_workers, plane_versions,
-- plane_vars, plane_secrets, plane_containers, plane_container_secrets,
-- plane_container_deployments, plane_container_env_snapshots,
-- plane_container_migrations, plane_publications, plane_secrets_store,
-- plane_hyperdrives, plane_pg_tenants, plane_registry_credentials and
-- plane_worker_moves, plane_cells (delete or status). The pull path compares the watermark against its
-- in-memory snapshot and recomputes on mismatch, so a new or direct SQL write
-- path cannot silently serve stale decrypted secrets. The version comes from
-- a global sequence so deleting and recreating a cell or its dirty row can
-- never repeat a watermark that was already served.
create sequence if not exists plane_render_inputs_version_seq;
create table if not exists plane_render_inputs_dirty (
  cell_id text primary key,
  version bigint not null
);
-- The watermark triggers look up migration history by container or deployment
-- (including done/rolled-back rows the partial active unique index omits).
create index if not exists plane_container_migrations_container
  on plane_container_migrations(container_id);
create index if not exists plane_container_migrations_deployment
  on plane_container_migrations(deployment_id);

create or replace function plane_render_inputs_mark(p_cell text) returns void
language plpgsql as $$
begin
  if p_cell is null or p_cell = '' then
    return;
  end if;
  insert into plane_render_inputs_dirty (cell_id, version)
  values (p_cell, nextval('plane_render_inputs_version_seq'))
  on conflict (cell_id) do update set version = excluded.version;
end
$$;

create or replace function plane_render_inputs_worker_moves_touch() returns trigger
language plpgsql as $$
begin
  if tg_op in ('UPDATE','DELETE') then
    perform plane_render_inputs_mark(old.source_cell_id);
    perform plane_render_inputs_mark(old.target_cell_id);
  end if;
  if tg_op in ('INSERT','UPDATE') then
    perform plane_render_inputs_mark(new.source_cell_id);
    perform plane_render_inputs_mark(new.target_cell_id);
  end if;
  return null;
end
$$;

create or replace function plane_render_inputs_worker_cell(p_worker text) returns text
language sql stable as $$
  select cluster_id from plane_workers where id = p_worker
$$;

create or replace function plane_render_inputs_container_cell(p_container text) returns text
language sql stable as $$
  select cluster_id from plane_containers where container_id = p_container
$$;

create or replace function plane_render_inputs_mark_migrations(
  p_container text,
  p_deployment text
) returns void
language plpgsql as $$
declare
  r record;
begin
  for r in
    select target_cell_id, source_cell_id
      from plane_container_migrations
     where (p_container is not null and container_id = p_container)
        or (p_deployment is not null and deployment_id = p_deployment)
  loop
    perform plane_render_inputs_mark(r.target_cell_id);
    perform plane_render_inputs_mark(r.source_cell_id);
  end loop;
end
$$;

create or replace function plane_render_inputs_mark_env_snapshot(p_snapshot text) returns void
language plpgsql as $$
declare
  r record;
begin
  for r in
    select target_cell_id, source_cell_id
      from plane_container_migrations
     where env_snapshot_id = p_snapshot
  loop
    perform plane_render_inputs_mark(r.target_cell_id);
    perform plane_render_inputs_mark(r.source_cell_id);
  end loop;
end
$$;

create or replace function plane_render_inputs_mark_secret_store(
  p_team text,
  p_store text,
  p_name text
) returns void
language plpgsql as $$
declare
  r record;
begin
  for r in
    select distinct w.cluster_id as cell_id
      from plane_workers w
      join plane_versions v on v.worker_id = w.id and v.version_id = w.active_version_id
      cross join lateral jsonb_array_elements(
        case when jsonb_typeof(v.row->'bindings') = 'array'
          then v.row->'bindings' else '[]'::jsonb end
      ) b
     where w.team_id = p_team
       and w.runtime = 'OF'
       and w.status = 'ACTIVE'
       and b->>'type' = 'SECRETS_STORE'
       and b->>'storeId' = p_store
       and b->>'secretName' = p_name
  loop
    perform plane_render_inputs_mark(r.cell_id);
  end loop;
end
$$;

create or replace function plane_render_inputs_mark_registry_credential(
  p_ref text,
  p_team text
) returns void
language plpgsql as $$
declare
  r record;
begin
  if p_ref is null or p_team is null then
    return;
  end if;
  -- Mirrors the refs CTE in collectRenderInputs: only cells whose containers,
  -- worker versions or migration shadows actually name this credential are
  -- affected. Keep the migration state lists in sync with
  -- containerMigrationShadow.ts.
  for r in
    select distinct cell_id from (
      select c.cluster_id as cell_id
        from plane_containers c
        join plane_container_deployments d on d.deployment_id = c.active_deployment_id
       where c.team_id = p_team
         and c.deleted_at is null
         and d.status = 'ACTIVE' and d.spec is not null
         and d.spec->>'imageCredentialRef' = p_ref
      union
      select w.cluster_id
        from plane_workers w
        join plane_versions v on v.worker_id = w.id and v.version_id = w.active_version_id
        cross join lateral jsonb_array_elements(
          case when jsonb_typeof(v.row->'containers') = 'array'
            then v.row->'containers' else '[]'::jsonb end
        ) ctr
       where w.team_id = p_team and w.runtime = 'OF'
         and ctr->>'imageCredentialRef' = p_ref
      union
      select w.cluster_id
        from plane_workers w
        join plane_versions v on v.worker_id = w.id and v.version_id = w.active_version_id
        cross join lateral jsonb_array_elements(
          case when jsonb_typeof(v.row->'containers') = 'array'
            then v.row->'containers' else '[]'::jsonb end
        ) ctr
        cross join lateral jsonb_array_elements(
          case when jsonb_typeof(ctr->'namedImages') = 'array'
            then ctr->'namedImages' else '[]'::jsonb end
        ) ni
       where w.team_id = p_team and w.runtime = 'OF'
         and ni->>'credentialRef' = p_ref
      union
      select mig.target_cell_id
        from plane_container_migrations mig
        join plane_containers c on c.container_id = mig.container_id
        join plane_container_deployments d
          on d.deployment_id = mig.deployment_id and d.container_id = mig.container_id
       where mig.team_id = p_team
         and c.cluster_id <> mig.target_cell_id
         and c.deleted_at is null and c.status in ('ACTIVE','STOPPED')
         and d.spec->>'imageCredentialRef' = p_ref
         and mig.state = any(array[
           'planned','quiescing','moving-data','deploying','verifying','awaiting-cutover','cutover'
         ])
      union
      select mig.source_cell_id
        from plane_container_migrations mig
        join plane_containers c on c.container_id = mig.container_id
        join plane_container_deployments d
          on d.deployment_id = mig.deployment_id and d.container_id = mig.container_id
       where mig.team_id = p_team
         and c.cluster_id <> mig.source_cell_id
         and c.deleted_at is null and c.status in ('ACTIVE','STOPPED')
         and d.spec->>'imageCredentialRef' = p_ref
         and mig.state = any(array['cutover','done'])
         and mig.source_cleanup_state = 'retained'
         and (
           mig.source_retain_until is not null
           or (mig.origin_kind = 'lost-cell-restore' and mig.source_retain_until is null)
         )
    ) cells
    where cell_id is not null
  loop
    perform plane_render_inputs_mark(r.cell_id);
  end loop;
end
$$;

create or replace function plane_render_inputs_cluster_touch() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    perform plane_render_inputs_mark(new.cluster_id);
  elsif tg_op = 'DELETE' then
    perform plane_render_inputs_mark(old.cluster_id);
  elsif old.cluster_id is distinct from new.cluster_id then
    perform plane_render_inputs_mark(old.cluster_id);
    perform plane_render_inputs_mark(new.cluster_id);
  else
    perform plane_render_inputs_mark(new.cluster_id);
  end if;
  return null;
end
$$;

create or replace function plane_render_inputs_worker_child_touch() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    perform plane_render_inputs_mark(plane_render_inputs_worker_cell(new.worker_id));
  elsif tg_op = 'DELETE' then
    perform plane_render_inputs_mark(plane_render_inputs_worker_cell(old.worker_id));
  elsif old.worker_id is distinct from new.worker_id then
    perform plane_render_inputs_mark(plane_render_inputs_worker_cell(old.worker_id));
    perform plane_render_inputs_mark(plane_render_inputs_worker_cell(new.worker_id));
  else
    perform plane_render_inputs_mark(plane_render_inputs_worker_cell(new.worker_id));
  end if;
  return null;
end
$$;

create or replace function plane_render_inputs_container_secret_touch() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    perform plane_render_inputs_mark(
      plane_render_inputs_container_cell(new.container_id));
  elsif tg_op = 'DELETE' then
    perform plane_render_inputs_mark(
      plane_render_inputs_container_cell(old.container_id));
  elsif old.container_id is distinct from new.container_id then
    perform plane_render_inputs_mark(
      plane_render_inputs_container_cell(old.container_id));
    perform plane_render_inputs_mark(
      plane_render_inputs_container_cell(new.container_id));
  else
    perform plane_render_inputs_mark(
      plane_render_inputs_container_cell(new.container_id));
  end if;
  return null;
end
$$;

create or replace function plane_render_inputs_containers_touch() returns trigger
language plpgsql as $$
begin
  if tg_op in ('UPDATE', 'DELETE') then
    perform plane_render_inputs_mark(old.cluster_id);
    perform plane_render_inputs_mark_migrations(old.container_id, null);
  end if;
  if tg_op in ('UPDATE', 'INSERT') then
    perform plane_render_inputs_mark(new.cluster_id);
    perform plane_render_inputs_mark_migrations(new.container_id, null);
  end if;
  return null;
end
$$;

create or replace function plane_render_inputs_deployments_touch() returns trigger
language plpgsql as $$
begin
  if tg_op in ('UPDATE', 'DELETE') then
    perform plane_render_inputs_mark(
      plane_render_inputs_container_cell(old.container_id));
    perform plane_render_inputs_mark_migrations(old.container_id, old.deployment_id);
  end if;
  if tg_op in ('UPDATE', 'INSERT') then
    perform plane_render_inputs_mark(
      plane_render_inputs_container_cell(new.container_id));
    perform plane_render_inputs_mark_migrations(new.container_id, new.deployment_id);
  end if;
  return null;
end
$$;

create or replace function plane_render_inputs_migrations_touch() returns trigger
language plpgsql as $$
begin
  if tg_op in ('UPDATE', 'DELETE') then
    perform plane_render_inputs_mark(old.target_cell_id);
    perform plane_render_inputs_mark(old.source_cell_id);
  end if;
  if tg_op in ('UPDATE', 'INSERT') then
    perform plane_render_inputs_mark(new.target_cell_id);
    perform plane_render_inputs_mark(new.source_cell_id);
  end if;
  return null;
end
$$;

create or replace function plane_render_inputs_env_snapshots_touch() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    perform plane_render_inputs_mark_env_snapshot(new.snapshot_id);
  elsif tg_op = 'DELETE' then
    perform plane_render_inputs_mark_env_snapshot(old.snapshot_id);
  elsif old.snapshot_id is distinct from new.snapshot_id then
    perform plane_render_inputs_mark_env_snapshot(old.snapshot_id);
    perform plane_render_inputs_mark_env_snapshot(new.snapshot_id);
  else
    perform plane_render_inputs_mark_env_snapshot(new.snapshot_id);
  end if;
  return null;
end
$$;

create or replace function plane_render_inputs_publications_touch() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    perform plane_render_inputs_mark(new.cell_id);
  elsif tg_op = 'DELETE' then
    perform plane_render_inputs_mark(old.cell_id);
  elsif old.cell_id is distinct from new.cell_id then
    perform plane_render_inputs_mark(old.cell_id);
    perform plane_render_inputs_mark(new.cell_id);
  else
    perform plane_render_inputs_mark(new.cell_id);
  end if;
  return null;
end
$$;

create or replace function plane_render_inputs_secrets_store_touch() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    perform plane_render_inputs_mark_secret_store(
      new.team_id, new.store_id, new.secret_name);
  elsif tg_op = 'DELETE' then
    perform plane_render_inputs_mark_secret_store(
      old.team_id, old.store_id, old.secret_name);
  elsif old.team_id is distinct from new.team_id
     or old.store_id is distinct from new.store_id
     or old.secret_name is distinct from new.secret_name then
    perform plane_render_inputs_mark_secret_store(
      old.team_id, old.store_id, old.secret_name);
    perform plane_render_inputs_mark_secret_store(
      new.team_id, new.store_id, new.secret_name);
  else
    perform plane_render_inputs_mark_secret_store(
      new.team_id, new.store_id, new.secret_name);
  end if;
  return null;
end
$$;

-- mTLS certificates are team-scoped, so the cluster-wide touch used for
-- hyperdrives/pg tenants cannot find the affected cells: scan the serving
-- versions that reference the certificate (same shape as secrets-store).
create or replace function plane_render_inputs_mark_mtls_certificate(
  p_team text,
  p_certificate text
) returns void
language plpgsql as $$
declare
  r record;
begin
  for r in
    select distinct w.cluster_id as cell_id
      from plane_workers w
      join plane_versions v on v.worker_id = w.id and v.version_id = w.active_version_id
      cross join lateral jsonb_array_elements(
        case when jsonb_typeof(v.row->'bindings') = 'array'
          then v.row->'bindings' else '[]'::jsonb end
      ) b
     where w.team_id = p_team
       and w.runtime = 'OF'
       and w.status = 'ACTIVE'
       and b->>'type' = 'MTLS_CERTIFICATE'
       and b->>'resourceId' = p_certificate
  loop
    perform plane_render_inputs_mark(r.cell_id);
  end loop;
end
$$;

create or replace function plane_render_inputs_mtls_certificates_touch() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    perform plane_render_inputs_mark_mtls_certificate(new.team_id, new.certificate_id);
  elsif tg_op = 'DELETE' then
    perform plane_render_inputs_mark_mtls_certificate(old.team_id, old.certificate_id);
  elsif old.team_id is distinct from new.team_id
     or old.certificate_id is distinct from new.certificate_id then
    perform plane_render_inputs_mark_mtls_certificate(old.team_id, old.certificate_id);
    perform plane_render_inputs_mark_mtls_certificate(new.team_id, new.certificate_id);
  else
    perform plane_render_inputs_mark_mtls_certificate(new.team_id, new.certificate_id);
  end if;
  return null;
end
$$;

create or replace function plane_render_inputs_registry_credentials_touch() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    perform plane_render_inputs_mark_registry_credential(
      new.credential_ref, new.team_id);
  elsif tg_op = 'DELETE' then
    perform plane_render_inputs_mark_registry_credential(
      old.credential_ref, old.team_id);
  elsif old.credential_ref is distinct from new.credential_ref
     or old.team_id is distinct from new.team_id then
    perform plane_render_inputs_mark_registry_credential(
      old.credential_ref, old.team_id);
    perform plane_render_inputs_mark_registry_credential(
      new.credential_ref, new.team_id);
  else
    perform plane_render_inputs_mark_registry_credential(
      new.credential_ref, new.team_id);
  end if;
  return null;
end
$$;

create or replace function plane_render_inputs_cells_delete_touch() returns trigger
language plpgsql as $$
begin
  perform plane_render_inputs_mark(old.cell_id);
  return null;
end
$$;

create or replace function plane_render_inputs_cells_status_touch() returns trigger
language plpgsql as $$
begin
  perform plane_render_inputs_mark(new.cell_id);
  return null;
end
$$;

drop trigger if exists plane_render_inputs_worker_moves on plane_worker_moves;
create trigger plane_render_inputs_worker_moves after insert or update or delete on plane_worker_moves
  for each row execute function plane_render_inputs_worker_moves_touch();
drop trigger if exists plane_render_inputs_workers on plane_workers;
create trigger plane_render_inputs_workers after insert or update or delete on plane_workers
  for each row execute function plane_render_inputs_cluster_touch();
drop trigger if exists plane_render_inputs_versions on plane_versions;
create trigger plane_render_inputs_versions after insert or update or delete on plane_versions
  for each row execute function plane_render_inputs_worker_child_touch();
drop trigger if exists plane_render_inputs_vars on plane_vars;
create trigger plane_render_inputs_vars after insert or update or delete on plane_vars
  for each row execute function plane_render_inputs_worker_child_touch();
drop trigger if exists plane_render_inputs_secrets on plane_secrets;
create trigger plane_render_inputs_secrets after insert or update or delete on plane_secrets
  for each row execute function plane_render_inputs_worker_child_touch();
drop trigger if exists plane_render_inputs_container_secrets on plane_container_secrets;
create trigger plane_render_inputs_container_secrets after insert or update or delete on plane_container_secrets
  for each row execute function plane_render_inputs_container_secret_touch();
drop trigger if exists plane_render_inputs_containers on plane_containers;
create trigger plane_render_inputs_containers after insert or update or delete on plane_containers
  for each row execute function plane_render_inputs_containers_touch();
drop trigger if exists plane_render_inputs_container_deployments on plane_container_deployments;
create trigger plane_render_inputs_container_deployments
  after insert or update or delete on plane_container_deployments
  for each row execute function plane_render_inputs_deployments_touch();
drop trigger if exists plane_render_inputs_container_migrations on plane_container_migrations;
create trigger plane_render_inputs_container_migrations
  after insert or update or delete on plane_container_migrations
  for each row execute function plane_render_inputs_migrations_touch();
drop trigger if exists plane_render_inputs_container_env_snapshots on plane_container_env_snapshots;
create trigger plane_render_inputs_container_env_snapshots
  after insert or update or delete on plane_container_env_snapshots
  for each row execute function plane_render_inputs_env_snapshots_touch();
drop trigger if exists plane_render_inputs_publications on plane_publications;
create trigger plane_render_inputs_publications after insert or update or delete on plane_publications
  for each row execute function plane_render_inputs_publications_touch();
drop trigger if exists plane_render_inputs_secrets_store on plane_secrets_store;
create trigger plane_render_inputs_secrets_store after insert or update or delete on plane_secrets_store
  for each row execute function plane_render_inputs_secrets_store_touch();
drop trigger if exists plane_render_inputs_hyperdrives on plane_hyperdrives;
create trigger plane_render_inputs_hyperdrives after insert or update or delete on plane_hyperdrives
  for each row execute function plane_render_inputs_cluster_touch();
drop trigger if exists plane_render_inputs_pg_tenants on plane_pg_tenants;
create trigger plane_render_inputs_pg_tenants after insert or update or delete on plane_pg_tenants
  for each row execute function plane_render_inputs_cluster_touch();
drop trigger if exists plane_render_inputs_mtls_certificates on plane_mtls_certificates;
create trigger plane_render_inputs_mtls_certificates
  after insert or update or delete on plane_mtls_certificates
  for each row execute function plane_render_inputs_mtls_certificates_touch();
drop trigger if exists plane_render_inputs_registry_credentials on plane_registry_credentials;
create trigger plane_render_inputs_registry_credentials
  after insert or update or delete on plane_registry_credentials
  for each row execute function plane_render_inputs_registry_credentials_touch();
drop trigger if exists plane_render_inputs_cells_delete on plane_cells;
create trigger plane_render_inputs_cells_delete after delete on plane_cells
  for each row execute function plane_render_inputs_cells_delete_touch();
drop trigger if exists plane_render_inputs_cells_status on plane_cells;
create trigger plane_render_inputs_cells_status after update of status on plane_cells
  for each row execute function plane_render_inputs_cells_status_touch();

-- Cursor-based watch log (GET /api/v1/watch). Append-only: mutations are
-- refused by the guard trigger below; only the retention sweep deletes rows,
-- setting `openflare.events_prune` locally for its transaction, and the
-- deferred commit trigger assigns `commit_seq`. Rows are written in the same
-- transaction as the state change they describe, never through an out-of-band
-- queue. `team_id` is null for cell/platform-wide events; team-scoped
-- principals only read rows whose team_id matches one of their grants.
--
-- `seq` is the row identity allocated on INSERT. Watch ordering and cursors
-- use `commit_seq`, assigned from a sequence by a DEFERRABLE INITIALLY
-- DEFERRED constraint trigger at commit time while holding a transaction
-- advisory lock. Commit order therefore matches commit_seq order across both
-- application writers and SQL trigger writers, so a cursor can never pass a
-- row whose transaction is still able to commit earlier. Rollbacks leave a
-- gap in commit_seq, which Watch tolerates because it pages over `>` without
-- assuming contiguous values.
create table if not exists plane_events (
  seq bigserial primary key,
  commit_seq bigint,
  kind text not null,
  resource_kind text not null,
  resource_id text not null,
  team_id text,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists plane_events_created_at on plane_events (created_at);

-- Lowest commit_seq still reachable by watch. The retention sweep advances it
-- in the same transaction that deletes rows, so no rolled-back event insert
-- can move the boundary and make a live cursor look expired.
create table if not exists plane_event_retention (
  id boolean primary key default true check (id),
  floor_seq bigint not null default 1 check (floor_seq >= 1),
  updated_at timestamptz not null default now()
);
insert into plane_event_retention (id) values (true) on conflict (id) do nothing;

drop trigger if exists plane_events_immutable on plane_events;
drop trigger if exists plane_events_commit_order on plane_events;
create sequence if not exists plane_events_commit_seq_seq;

-- Upgrades from the insert-ordered log keep the existing sequence as each
-- row's commit position and continue the new commit sequence after every old
-- value, including pruned rows' retention floor.
do $$
begin
  if not exists (
    select 1 from pg_attribute
     where attrelid = 'plane_events'::regclass
       and attname = 'commit_seq'
       and not attisdropped
  ) then
    alter table plane_events add column commit_seq bigint;
    update plane_events set commit_seq = seq where commit_seq is null;
    perform setval(
      'plane_events_commit_seq_seq',
      greatest(
        coalesce((select max(seq) from plane_events), 0),
        coalesce((select floor_seq - 1 from plane_event_retention where id=true), 0),
        coalesce(
          pg_sequence_last_value(pg_get_serial_sequence('plane_events', 'seq')::regclass),
          0
        )
      ) + 1,
      false
    );
  end if;
end
$$;

create unique index if not exists plane_events_commit_seq_key on plane_events (commit_seq);
create index if not exists plane_events_kind_commit_seq on plane_events (kind, commit_seq);
create index if not exists plane_events_team_commit_seq on plane_events (team_id, commit_seq)
  where team_id is not null;
drop index if exists plane_events_kind_seq;
drop index if exists plane_events_team_seq;

create or replace function plane_events_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' and coalesce(current_setting('openflare.events_prune', true), '') = 'on' then
    return old;
  end if;
  if tg_op = 'UPDATE'
     and coalesce(current_setting('openflare.event_commit_seq', true), '') = 'on'
     and old.commit_seq is null
     and new.commit_seq is not null
     and new.seq = old.seq
     and new.kind = old.kind
     and new.resource_kind = old.resource_kind
     and new.resource_id = old.resource_id
     and new.team_id is not distinct from old.team_id
     and new.payload is not distinct from old.payload
     and new.created_at = old.created_at then
    return new;
  end if;
  raise exception 'plane_events is append-only' using errcode = '42501';
end
$$;
create trigger plane_events_immutable before update or delete on plane_events
  for each row execute function plane_events_guard();

-- Serialize the deferred commit work, then assign the event's position in
-- commit order. The transaction advisory lock is released only after this
-- transaction becomes visible, so another committing writer cannot receive a
-- lower commit_seq while its row is still uncommitted. Trigger writers go
-- through the same table trigger as appendPlaneEvent.
create or replace function plane_events_assign_commit_seq() returns trigger
language plpgsql as $$
begin
  perform pg_advisory_xact_lock(hashtext('openflare-plane-event-commit'));
  perform set_config('openflare.event_commit_seq', 'on', true);
  update plane_events
     set commit_seq = nextval('plane_events_commit_seq_seq')
   where seq = new.seq
     and commit_seq is null;
  perform set_config('openflare.event_commit_seq', 'off', true);
  return null;
end
$$;
create constraint trigger plane_events_commit_order
  after insert on plane_events
  deferrable initially deferred
  for each row execute function plane_events_assign_commit_seq();

-- Cell operations arrive from many resource endpoints but all share these
-- two tables. A trigger records creation and status transitions inside the
-- writer's own transaction, including ACKs, sweeps and cutover expiries, so
-- no endpoint can forget the event and no extra application round trip is
-- required. Payloads deliberately exclude op payloads/results because those
-- can carry secrets or SQL text.
create or replace function plane_cell_ops_event() returns trigger
language plpgsql as $$
declare
  event_team text;
begin
  if tg_op = 'INSERT' or old.status is distinct from new.status then
    event_team := coalesce(
      new.team_id,
      (select team_id from plane_workers where id = new.worker_id)
    );
    insert into plane_events (kind, resource_kind, resource_id, team_id, payload)
    values (
      'cell_op.state_changed',
      'cell_op',
      new.id,
      event_team,
      jsonb_build_object(
        'channel', 'cell',
        'cellId', new.cell_id,
        'opId', new.id,
        'kind', new.kind,
        'status', new.status,
        'previousStatus', case when tg_op = 'UPDATE' then old.status else null end
      )
    );
  end if;
  return new;
end
$$;
drop trigger if exists plane_cell_ops_event on plane_cell_ops;
create trigger plane_cell_ops_event after insert or update on plane_cell_ops
  for each row execute function plane_cell_ops_event();

create or replace function plane_d1_ops_event() returns trigger
language plpgsql as $$
declare
  event_team text;
begin
  if tg_op = 'INSERT' or old.status is distinct from new.status then
    event_team := coalesce(
      new.team_id,
      (select team_id from plane_d1_databases where database_id = new.database_id)
    );
    insert into plane_events (kind, resource_kind, resource_id, team_id, payload)
    values (
      'd1_op.state_changed',
      'd1_op',
      new.id,
      event_team,
      jsonb_build_object(
        'channel', 'd1',
        'cellId', new.cell_id,
        'opId', new.id,
        'kind', new.kind,
        'status', new.status,
        'previousStatus', case when tg_op = 'UPDATE' then old.status else null end
      )
    );
  end if;
  return new;
end
$$;
drop trigger if exists plane_d1_ops_event on plane_d1_ops;
create trigger plane_d1_ops_event after insert or update on plane_d1_ops
  for each row execute function plane_d1_ops_event();
