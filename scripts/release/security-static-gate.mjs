#!/usr/bin/env node
/**
 * Release-only static security gate.
 *
 * This is intentionally not a generic linter. It pins the small set of
 * invariant shapes that carry the project's security boundaries, informed by
 * recent failure modes in adjacent self-hosted deployment platforms:
 *
 * - Dokploy GHSA-c68r-7wg9-p7v2 / GHSA-899j-cjwp-v4gw / GHSA-6hx3-6r7f-pw6w:
 *   authenticated-but-unauthorized terminal/log channels, command construction
 *   from user-controlled paths, and directory escape outside the intended tree.
 * - Coolify GHSA-mv4c-9x67-rrmv / GHSA-qqrq-r9h4-x6wp / GHSA-652w-qv22-2r7c:
 *   path traversal to privileged write/RCE, authenticated command injection,
 *   and terminal authorization confused with mere authentication.
 * - CVE-2025-13466, CVE-2025-30153 and recent undici decompression DoS
 *   advisories: small compressed or syntactically expensive inputs must not
 *   become unbounded memory, CPU, disk, or child-process work.
 *
 * Dynamic behavior is covered by the release workflow's focused e2e lanes.
 * This script is the regression fence for source-level invariants that are
 * cheap to check exactly.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, posix, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

const requiredTokens = [
  {
    file: 'scripts/restore.sh',
    why: 'root restore requires an independent artifact digest, safe staged extraction, digest-pinned network-isolated helper containers, and the release compose template instead of archive-supplied orchestration',
    tokens: [
      'root restore requires --sha256 HEX',
      '--skip-verify is accepted only with --verify-only',
      'restore_archive_extract',
      'ignoring archived state/docker-compose.yml',
      'COMPOSE_FILE="${REPO_ROOT}/docker-compose.all-in-one.yml"',
      "ALPINE_IMAGE='alpine:3.22@sha256:",
      '--network none --read-only',
    ],
  },
  {
    file: 'scripts/restore-volume.sh',
    why: 'container volume archives validate to ordinary files/directories before extraction, extract without archive ownership or raw permission control, and keep the fallback decryption identity out of the networked package-install container',
    tokens: [
      'validate_volume_archive',
      '--no-same-owner',
      '--no-same-permissions',
      'member path traversal',
      'not a regular file or directory',
      'MAX_EXTENDED_HEADER_BYTES',
      'sparse archive member',
      'format=tarfile.GNU_FORMAT',
      'find /restore -mindepth 1 ! -type f ! -type d -print -quit',
      '--network none --read-only',
      '--cap-drop=ALL',
      '--cap-add=DAC_OVERRIDE',
      '--security-opt=no-new-privileges',
      'the identity key is not mounted in this networked step',
      '-v "$identity_abs":/identity:ro "$TOOL_IMAGE"',
    ],
  },
  {
    file: 'scripts/install/lib/restorearchive.sh',
    why: 'backup archives extract as bounded ordinary files/directories inside the backup contract without archive ownership, permission, link, traversal or expansion control',
    tokens: [
      '--no-same-owner',
      '--no-same-permissions',
      'member path traversal',
      'not a regular file or directory',
      'restore_archive_validate_members',
      'OPENFLARE_RESTORE_MAX_MEMBERS',
      'OPENFLARE_RESTORE_MAX_MEMBER_BYTES',
      'OPENFLARE_RESTORE_MAX_TOTAL_BYTES',
      'OPENFLARE_RESTORE_MIN_FREE_BYTES',
    ],
  },
  {
    file: 'scripts/install/lib/cli.sh',
    why: 'ofctl restore cannot turn an archive-adjacent checksum or verification bypass into restore authorization, and the ofctl backup copy streams the secret-bearing artifact into a private mkstemp staging file (mode 0600, unpredictable name) instead of a predictable permissive temp path',
    tokens: [
      'corruption detection only, not restore authorization',
      '--skip-verify cannot prepare a root restore',
      'restore_archive_extract',
      'mktemp -d "$output/.openflare-backup.XXXXXX"',
      'mktemp "$staging/.$file.part.XXXXXX"',
      'exec "$container" cat "/backups-ro/$file"',
    ],
  },
  {
    file: 'scripts/enroll-node.sh',
    why: 'the plane admin token is never sent to a plaintext non-loopback plane URL',
    tokens: [
      'validate_plane_url',
      'parsed.username is not None or parsed.password is not None',
      '"127.0.0.1", "::1", "localhost"',
      '--proto "$PLANE_PROTO"',
      '--proto-redir "$PLANE_PROTO"',
    ],
  },
  {
    file: 'scripts/templates/check-manifests.mjs',
    why: 'template registry manifest and token exchanges are time-bounded and byte-capped before parsing or hashing',
    tokens: [
      'REGISTRY_FETCH_TIMEOUT_MS',
      'REGISTRY_TOKEN_MAX_BYTES',
      'REGISTRY_MANIFEST_MAX_BYTES',
      'readBoundedResponseJson',
      'readBoundedResponseBody',
    ],
  },
  {
    file: 'apps/plane/src/admin/index.ts',
    why: 'the management API authenticates every non-PKCE route before dispatch',
    tokens: [
      "app.use('/api/v1/*'",
      'CLI_AUTH_EXCHANGE_PATH',
      'authorizeApiKey',
      'authorizeWorkerToken',
      'authorizeMember',
    ],
  },
  {
    file: 'apps/plane/src/gitPreviews.ts',
    why: 'fork PR previews build only an approved head SHA, never receive production secrets and cannot bind shared resources unless opted in',
    tokens: [
      // Worker PR previews and standalone app previews each carry these.
      { token: 'pr.isFork && approvedSha !== pr.headSha', min: 2 },
      { token: 'buildEnvironment: null', min: 2 },
      'OF_PREVIEW_HEAD_CHANGED',
      // The binding policy itself is checked in previewArtifactPolicy.ts below.
      "from './previewArtifactPolicy.js'",
    ],
  },
  {
    file: 'apps/plane/src/previewArtifactPolicy.ts',
    why: 'preview deployments cannot bind shared resources unless opted in, and never declare workflows, hostnames or Flagship apps',
    tokens: [
      'PREVIEW_SAFE_BINDING_TYPES.has(binding.type) || policy.allowResourceBindings',
      'PREVIEW_SAFE_RESOLVE_FAMILIES.has(family)',
      'OF_PREVIEW_BINDING_DENIED',
      { token: 'if (declarationDenial) previewDenied(declarationDenial)', min: 2 },
    ],
  },
  {
    file: 'apps/plane/src/admin/gitDeploymentResources.ts',
    why: 'resource resolution for preview Workers passes the preview binding gate before any lookup or create',
    tokens: ['assertPreviewResolveAllowed('],
  },
  {
    file: 'apps/plane/src/gitProviders/shared.ts',
    why: 'pull request fork detection fails closed when the head repository is unknown',
    tokens: ['isFork: input.isFork ?? true'],
  },
  {
    file: 'apps/plane/src/admin/gitDeploymentArtifacts.ts',
    why: 'git-built versions of preview Workers pass the preview binding gate',
    tokens: ['assertPreviewVersionAllowed'],
  },
  {
    file: 'apps/plane/src/admin/workerGuards.ts',
    why: 'platform-managed and preview Workers are plane-owned and refused by the general Worker routes',
    tokens: [
      'export function assertNotSystemWorker',
      'export function assertNotPreviewWorker',
      'OF_PREVIEW_MANAGED',
    ],
  },
  {
    file: 'apps/plane/src/admin/workers.ts',
    why: 'every Worker deploy and version route refuses platform-managed and preview Workers',
    tokens: [{ token: 'assertNotSystemWorker(name)', min: 5 }],
  },
  {
    file: 'apps/plane/src/admin/workerLifecycleRoutes.ts',
    why: 'Worker create reserves the preview name prefix; edit and delete refuse platform-managed and preview Workers',
    tokens: [
      { token: 'assertNotSystemWorker(', min: 2 },
      'assertNotSystemWorker(name)',
      'reserved for previews',
    ],
  },
  {
    file: 'apps/git-runner/lib/gitClone.mjs',
    why: 'preview clones fetch only provider PR head refs and still verify the exact commit',
    tokens: ['isPreviewFetchRef(input.fetchRef)', 'GIT_COMMIT_MISMATCH'],
  },
  {
    file: 'apps/git-runner/lib/egressGuard.mjs',
    why: 'self-hosted forge egress validates every DNS answer and pins status and clone connections under the private-network policy',
    tokens: [
      'export function createPrivateNetworkPinnedLookup',
      'export async function resolvePrivateNetworkAddress',
      'export async function resolvesUnderPrivateNetworkPolicy',
      'export function privateNetworkOrPublicIp',
      '(a === 169 && b === 254)',
      "literal === '169.254.169.254' || literal === '100.100.100.200'",
    ],
  },
  {
    file: 'apps/git-runner/lib/providers/forge.mjs',
    why: 'forge commit statuses use the pinned connect-time lookup and never follow redirects',
    tokens: [
      'createPrivateNetworkPinnedLookup',
      'resolvesUnderPrivateNetworkPolicy',
      'agent: false',
      'lookup: input.lookup',
    ],
  },
  {
    file: 'apps/plane/src/admin/apiKeys.ts',
    why: 'API keys are scoped by matched route template and cannot mint themselves',
    tokens: [
      'matchedRoutes',
      'MASTER_ONLY_SEGMENTS',
      "'api-tokens'",
      "'secrets-store'",
      'revoked_at is null',
      'expires_at>now()',
      'OF_API_KEY_MASTER_ONLY',
    ],
  },
  {
    file: 'apps/plane/src/admin/cells.ts',
    why: 'the cell pull token (sole credential for internal secret pulls) is issued only with the master token',
    tokens: ['requireMasterToken(c, deps)'],
  },
  {
    file: 'apps/plane/src/admin/edge.ts',
    why: 'edge-router tokens are minted, listed and revoked only with the master token',
    tokens: ['requireMasterToken(c, deps)'],
  },
  {
    file: 'apps/plane/src/admin/secretsStore.ts',
    why: 'team secrets-store values are written and deleted only with the master token',
    tokens: ['requireMasterToken(c, deps)'],
  },
  {
    file: 'apps/plane/src/admin/services/hyperdrive.ts',
    why: 'Hyperdrive origins reject non-public DNS answers before credentials are stored, replaced, or rotated',
    tokens: [
      'resolvesGloballyRoutable',
      'globally routable addresses',
      {
        token: 'assertPublicHyperdriveHost(originShape.parts.host, resolveHyperdriveHost)',
        min: 2,
      },
      'assertPublicHyperdriveHost(connectionShape.parts.host, resolveHyperdriveHost)',
    ],
  },
  {
    file: 'apps/plane/src/admin/services/pg.ts',
    why: 'PG endpoints reject non-public DNS answers before tokens are stored or rotated',
    tokens: [
      'resolvesGloballyRoutable',
      'globally routable addresses',
      { token: 'assertPublicPgEndpoint(body.endpoint, resolvePgHost)', min: 2 },
      { token: 'assertPublicPgEndpoint(String(existing.endpoint), resolvePgHost)', min: 2 },
    ],
  },
  {
    file: 'apps/plane/src/outboundUrl.ts',
    why: 'single SSRF guard: webhooks/MCP metadata dial only globally routable addresses; forge URLs never reach loopback, link-local or metadata hosts',
    tokens: [
      'export function globallyRoutableIp',
      'export function createPinnedLookup',
      'export function blockedEgressHost',
      '(a === 169 && b === 254)',
      '(a & 0xffc0) === 0xfe80',
      "literal === '169.254.169.254' || literal === '100.100.100.200'",
      "'metadata.google.internal'",
      'internalHostname',
    ],
  },
  {
    file: 'apps/plane/src/notifications/webhook.ts',
    why: 'webhook deliveries pin vetted DNS answers, never follow redirects and cap sizes',
    tokens: [
      'createPinnedLookup',
      'globallyRoutableIp',
      'redirects are not followed',
      'WEBHOOK_MAX_RESPONSE_BYTES',
      'timingSafeEqual',
    ],
  },
  {
    file: 'apps/plane/src/tlsProbe.ts',
    why: 'TLS probe dials only guard-approved resolved addresses, so tenant-controlled DNS cannot steer its handshake to private, loopback, link-local or metadata services',
    tokens: ['globallyRoutableIp', 'addressGuard', "kind: 'blocked'", 'filterProbeAddresses'],
  },
  {
    file: 'apps/plane/src/notifications/outbox.ts',
    why: 'notification payloads are secret-redacted before they are persisted or sent',
    tokens: ['redactJson(event.data'],
  },
  {
    file: 'apps/plane/src/audit.ts',
    why: 'audit details share the redaction module and drop credential-shaped strings whole',
    tokens: ['sanitizeJson(details', 'looksLikeCredential(text) ? REDACTED : text'],
  },
  {
    file: 'apps/plane/src/admin/notifications.ts',
    why: 'channel targets/secrets are sealed, URLs masked, and lookups stay inside their team',
    tokens: [
      'deps.secrets.encrypt(secret, secretContexts.notificationChannelSecret(id))',
      'maskWebhookUrl',
      'team_id is not distinct from',
      'OF_SMTP_NOT_CONFIGURED',
    ],
  },
  {
    file: 'apps/plane/src/admin/members.ts',
    why: 'member credentials stay team-scoped and ambient Basic auth is CSRF-gated',
    tokens: [
      'x-openflare-console-request',
      'plane_team_members',
      'join plane_workers',
      'allow_member_container_deploy',
    ],
  },
  {
    file: 'apps/plane/src/admin/workerTokens.ts',
    why: 'worker tokens remain pinned to exactly one worker and operation grant, are issued only with the master token, and expire within the TTL cap',
    tokens: [
      'worker_id',
      'revoked_at is null',
      'expires_at>now()',
      'url.searchParams.getAll',
      'requireMasterToken(c, deps)',
      'WORKER_TOKEN_MAX_TTL_MS',
    ],
  },
  {
    file: 'apps/plane/src/routes.ts',
    why: 'internal cell, edge, and backup channels have independent bearer boundaries',
    tokens: ['plane_edge_tokens', 'registerInternalCellRoutes', 'registerInternalBackupRoutes'],
  },
  {
    file: 'apps/plane/src/internal/cellRoutes.ts',
    why: 'the cell-controller channel keeps a per-cell constant-time bearer boundary',
    tokens: [
      'plane_cell_tokens',
      "c.req.param('clusterId')",
      'timingSafeEqual',
      'Invalid cell controller token',
      'OF_CELL_MISMATCH',
    ],
  },
  {
    file: 'apps/plane/src/internal/backupRoutes.ts',
    why: 'the backup-runner channel keeps its own constant-time bearer boundary',
    tokens: [
      "app.use('/api/internal/backup/*'",
      'deps.backupToken',
      'timingSafeEqual',
      'Invalid backup token',
      'OF_BACKUP_UNAUTHORIZED',
    ],
  },
  {
    file: 'apps/plane/src/internal/cellTelemetryRoutes.ts',
    why: 'cell meter ingest cannot attribute usage to workers outside the reporting cell placement history',
    tokens: [
      'plane_worker_placements',
      'ownedMeterWorkers',
      'METER_PLACEMENT_SKEW_MS',
      'accepted: entries.length',
      'rejected',
    ],
  },
  {
    file: 'apps/plane/src/schema.sql',
    why: 'worker placement ownership history is durable, trigger-maintained, and append-only',
    tokens: [
      'create table if not exists plane_worker_placements',
      'plane_worker_placements_track',
      'plane_worker_placements_guard',
      'plane_workers_placement_insert',
      'plane_workers_placement_delete',
    ],
  },
  {
    file: 'apps/plane/src/admin/context.ts',
    why: 'JSON ingress is size-capped while streaming rather than after buffering',
    tokens: ['MAX_JSON', 'readBoundedStream', 'total > max', 'reader.cancel', 'JSON.parse'],
  },
  {
    file: 'apps/plane/src/githubWebhook.ts',
    why: 'public webhook ingress is fixed-path, bounded, and authenticates the raw body before parsing',
    tokens: [
      'MAX_WEBHOOK_BODY',
      'readBody(c, MAX_WEBHOOK_BODY)',
      'provider.verifyWebhookSignature(secret, delivery)',
      '_SIGNATURE_INVALID',
      'isValidGitHubSignature',
    ],
  },
  {
    file: 'apps/plane/src/gitProviders/github.ts',
    why: 'GitHub webhooks are HMAC-SHA256 verified over the raw body with a constant-time compare',
    tokens: [
      'isValidGitHubSignature',
      "createHmac('sha256', secret).update(rawBody)",
      'timingSafeEqual',
      'x-hub-signature-256',
    ],
  },
  {
    file: 'apps/plane/src/githubWebhook.ts',
    why: 'forge connection webhooks share the bounded ingress and answer unknown or removed connections like a bad signature',
    tokens: [
      'registerGitConnectionWebhook',
      "status <> 'REMOVED'",
      'if (!row) throw unauthorized()',
      'secretContexts.gitConnectionWebhookSecret(connectionIdOf(c))',
    ],
  },
  {
    file: 'apps/plane/src/gitProviders/forge.ts',
    why: 'forge shared-token webhook secrets are compared in constant time without leaking length',
    tokens: ['constantTimeEqual', "createHash('sha256')", 'timingSafeEqual(left, right)'],
  },
  {
    file: 'apps/plane/src/gitProviders/gitlab.ts',
    why: 'GitLab webhooks authenticate X-Gitlab-Token with a bounded, constant-time compare',
    tokens: ['x-gitlab-token', 'token.length > 1024', 'constantTimeEqual(token, secret)'],
  },
  {
    file: 'apps/plane/src/gitProviders/gitea.ts',
    why: 'Gitea webhooks are HMAC-SHA256 verified over the raw body with a constant-time compare',
    tokens: [
      'isValidGiteaSignature',
      "createHmac('sha256', secret).update(rawBody)",
      'timingSafeEqual',
      'x-gitea-signature',
    ],
  },
  {
    file: 'apps/plane/src/gitProviders/baseUrl.ts',
    why: 'forge base URLs that receive stored tokens are https-only and cannot target loopback, link-local or metadata hosts',
    tokens: [
      'must use https',
      'must not contain credentials',
      "blockedEgressHost(hostname, 'private-network')",
    ],
  },
  {
    file: 'apps/plane/src/admin/gitConnections.ts',
    why: 'forge connection tokens and webhook secrets are sealed at rest, never returned, and connection create/patch are master-only',
    tokens: [
      'secretContexts.gitConnectionAccessToken',
      'secretContexts.gitConnectionWebhookSecret',
      'hasAccessToken: true',
      'OF_GIT_CONNECTION_MASTER_ONLY',
      { token: 'requireMaster(c, deps)', min: 2 },
    ],
  },
  {
    file: 'apps/plane/src/admin/audit.ts',
    why: 'audit reporting trusts caller-supplied actor identity, so POST requires the master bearer token and refuses session principals',
    tokens: ['requireBearerMasterToken', "c.req.method === 'POST'"],
  },
  {
    file: 'apps/plane/src/s3Client.ts',
    why: 'plane-dialed backup S3 requests pin DNS at connect time under the private-network policy and never follow redirects to an unvetted host',
    tokens: ['createPinnedLookup', 'privateNetworkOrPublicIp', 'loopbackOrMetadataHostname'],
  },
  {
    file: 'apps/plane/src/admin/config.ts',
    why: 'worker env writes cannot amplify render-inputs or database memory without a namespace budget',
    tokens: ['OF_MAX_WORKER_ENV_ENTRIES', 'OF_MAX_WORKER_ENV_VALUE_BYTES', 'assertWorkerEnvBudget'],
  },
  {
    file: 'apps/plane/src/admin/workerVersions.ts',
    why: 'version deployment validates the complete worker env namespace before activation',
    tokens: ['OF_MAX_WORKER_ENV_ENTRIES', 'OF_WORKER_ENV_LIMIT'],
  },
  {
    file: 'apps/plane/src/admin/workerVersionSchemas.ts',
    why: 'version deployment bounds every worker env value before activation',
    tokens: ['OF_MAX_WORKER_ENV_VALUE_BYTES', "Buffer.byteLength(value, 'utf8')"],
  },
  {
    file: 'apps/plane/src/mcp/server.ts',
    why: 'MCP requires OAuth and constrains JSON-RPC, bridge fanout, responses, and concurrency',
    tokens: [
      'MAX_EXECUTE_REQUESTS = 32',
      'MAX_RESPONSE_BYTES = 512 * 1024',
      'SandboxConcurrencyLimiter',
      'readBody(c, 1024 * 1024)',
      'rate_limited',
    ],
  },
  {
    file: 'apps/plane/src/mcp/sandbox.ts',
    why: 'MCP guest code has CPU, memory, capability, and host-operation bounds',
    tokens: [
      'runtime.setMemoryLimit',
      'shouldInterruptAfterDeadline',
      'MAX_PENDING_HOST_OPERATIONS',
    ],
  },
  {
    file: 'apps/plane/src/mcp/oauth.ts',
    why: 'OAuth/PKCE and client-metadata fetch are redirect- and DNS-rebinding-resistant',
    tokens: [
      'PKCE S256 is required',
      'createCimdPinnedLookup',
      'limitedResponseText',
      "redirect: 'error'",
      'readBody(c, 32 * 1024)',
    ],
  },
  {
    file: 'apps/plane/src/imageResolver.ts',
    why: 'registry resolution cannot become an SSRF or memory-amplification primitive',
    tokens: [
      'createPinnedLookup',
      'registryAddressGuard',
      'response too large',
      'registry must be https',
      'assertCredentialScope',
    ],
  },
  {
    file: 'packages/runner-core/src/process.mjs',
    why: 'runner subprocesses are argv-based, shell-free, time-bounded, and output-capped',
    tokens: ['shell: false', 'maxOutputBytes', 'timeoutMs', 'SIGKILL'],
  },
  {
    file: 'apps/git-runner/lib/gitClone.mjs',
    why: 'git clones cannot escape the HTTPS transport, inherit credentials, or reconnect to a different DNS answer than the vetted one',
    tokens: [
      "GIT_ALLOW_PROTOCOL: 'https'",
      "GIT_TERMINAL_PROMPT: '0'",
      "GIT_CONFIG_GLOBAL: '/dev/null'",
      "'http.followRedirects'",
      "'http.curloptResolve'",
      'GIT_CLONE_HOST_BLOCKED',
      'resolvePrivateNetworkAddress',
      'maxOutputBytes: 128 * 1024',
    ],
  },
  {
    file: 'apps/git-runner/lib/dockerBuild.mjs',
    why: 'untrusted builds are container-isolated with hard CPU/memory/pids and no host credential boundary',
    tokens: [
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--pids-limit',
      '--memory',
      '--cpus',
      '/var/run/docker.sock',
      'DOCKER_HOST',
      'assertBuildContainerSpecIsolated(spec)',
    ],
  },
  {
    file: 'apps/git-runner/lib/artifact.mjs',
    why: 'artifact payload paths cannot traverse outside the artifact tree',
    tokens: ['safeArtifactPayloadPath', "segment === '..'", 'path.length > 1024'],
  },
  {
    file: 'apps/plane/src/admin/gitCatalog.ts',
    why: 'private catalog responses cannot amplify memory before validation',
    tokens: ['readBoundedResponseJson'],
  },
  {
    file: 'apps/plane/src/tlsMaterializer.ts',
    why: 'plane hostname responses consumed by the materializer are byte-capped',
    tokens: ['readBoundedResponseJson'],
  },
  {
    file: 'apps/git-runner/lib/githubApp.mjs',
    why: 'GitHub API responses are byte-capped before JSON parsing',
    tokens: ['readBoundedResponseJson'],
  },
  {
    file: 'apps/git-runner/lib/planeClient.mjs',
    why: 'control-plane responses consumed by the runner are byte-capped',
    tokens: ['readBoundedResponseJson'],
  },
  {
    file: 'scripts/upgrade/fixture.mjs',
    why: 'upgrade release downloads are byte-capped before fixture or digest validation',
    tokens: [
      'readBoundedResponseText',
      'UPGRADE_FIXTURE_MAX_BYTES',
      'IMAGE_DIGEST_RECORD_MAX_BYTES',
    ],
  },
  {
    file: 'scripts/release/lib/installer-release.mjs',
    why: 'release verification downloads are time-bounded and byte-capped while streaming',
    tokens: [
      'RELEASE_ASSET_DOWNLOAD_TIMEOUT_MS',
      'RELEASE_ASSET_MAX_BYTES',
      'signal: AbortSignal.timeout(timeoutMs)',
      'readBoundedAssetBytes',
      'total > maxBytes',
      'reader.cancel',
    ],
  },
  {
    file: 'scripts/install/lib/preflight.sh',
    why: 'automatic Docker installation accepts the APT repository key only when its parsed primary-key fingerprint equals the pinned Docker publishing key',
    tokens: [
      "DOCKER_APT_REPOSITORY_KEY_FINGERPRINT='9DC858229FC7DD38854AE2D88D81803C0EBFCD88'",
      '--show-keys --with-colons',
      'fingerprint_count',
      'fingerprint mismatch',
    ],
  },
  {
    file: '.github/workflows/release-images.yml',
    why: 'the direct-compose release bundle and stable installer assets are hashed and bound into the signed digest record before signing',
    tokens: [
      'scripts/release/stamp-compose-digests.mjs',
      'openflare-compose.tar.gz',
      'compose-sha256',
      'scripts/release/bind-installer-assets.mjs',
      '--digests dist/release-assets/image-digests.txt',
    ],
  },
  {
    file: 'apps/updater/lib/cloudflareDns.mjs',
    why: 'Cloudflare API responses are byte-capped before JSON parsing',
    tokens: ['readBoundedResponseJson'],
  },
  {
    file: 'apps/updater/lib/registry.mjs',
    why: 'registry metadata responses are byte-capped before JSON parsing',
    tokens: ['readBoundedResponseJson'],
  },
  {
    file: 'packages/advisory-feed/index.mjs',
    why: 'advisory feed redirects are validated as credential-free HTTPS before another request is issued',
    tokens: [
      "redirect: 'manual'",
      '${label} redirected to a non-https URL',
      '${label} redirect target must not embed credentials',
      'maxRedirects',
    ],
  },
  {
    file: 'apps/updater/server.mjs',
    why: 'the Docker-bearing updater is a fixed, token-authenticated, small-JSON control surface',
    tokens: [
      'OPENFLARE_UPDATER_TOKEN must be at least 32 characters',
      'timingSafeEqual',
      'readJsonBody(req, limit = 16 * 1024)',
    ],
  },
  {
    file: 'apps/updater/lib/proc.mjs',
    why: 'updater subprocesses are argv-based with deadlines, process-group kill, and bounded output',
    tokens: ['spawn(command, args', 'timeoutMs', 'SIGKILL', 'cappedAppend'],
  },
  {
    file: 'apps/console/server/main.mjs',
    why: 'the console cannot anonymously lend the server-side admin token and mutations are CSRF-gated',
    tokens: [
      'CONSOLE_AUTH_PASSWORD must be at least 16 characters',
      'x-openflare-console-request',
      'CLI_AUTH_EXCHANGE_PATH',
      'delete req.headers.authorization',
    ],
  },
  {
    file: 'apps/console/server/proxy.mjs',
    why: 'large proxied uploads/downloads stream with backpressure instead of console memory buffering',
    tokens: ['Readable.toWeb(req)', "duplex = 'half'", 'pipeline', "redirect: 'manual'"],
  },
]

/** Return the required invariant tokens absent from `text`. */
// A token is a string that must appear at least once, or `{ token, min }`
// when the invariant must hold on several code paths in the same file.
export function missingRequiredTokens(text, tokens) {
  return tokens
    .map((entry) => (typeof entry === 'string' ? { token: entry, min: 1 } : entry))
    .filter(({ token, min }) => text.split(token).length - 1 < min)
    .map(({ token }) => token)
}

function isProductionSource(path) {
  return (
    /\.(?:mjs|js|ts)$/.test(path) &&
    !/(^|\/)(test|tests|__tests__)(\/|$)/.test(path) &&
    !/\.(?:test|spec)\.(?:mjs|js|ts)$/.test(path)
  )
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (['node_modules', 'dist', '.output', '.nuxt', '.git'].includes(name)) continue
    const path = join(dir, name)
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) continue
    if (stat.isDirectory()) walk(path, out)
    else if (isProductionSource(path)) out.push(path)
  }
  return out
}

const ZOD_MEMORY_FIX = [4, 6, 6]
const HONO_STATIC_MIDDLEWARE_FIX = [2, 1, 3]

function versionBefore(parts, minimum) {
  for (let index = 0; index < minimum.length; index++) {
    if (parts[index] !== minimum[index]) return parts[index] < minimum[index]
  }
  return false
}

/** Validate a simple caret/tilde/exact dependency floor. Complex ranges fail
 * closed because their lower bound is not machine-proven by this release gate. */
export function dependencyFloorProblems(path, text, dependency, minimum, advisory) {
  let version
  try {
    version = JSON.parse(text).dependencies?.[dependency]
  } catch {
    return [`${path}: package.json must be valid JSON for dependency security floor checks`]
  }
  const match = /^[~^]?(\d+)\.(\d+)\.(\d+)$/.exec(String(version ?? ''))
  if (!match) return [`${path}: ${dependency} must use a simple exact/caret/tilde version floor`]
  const parts = match.slice(1).map(Number)
  return versionBefore(parts, minimum)
    ? [`${path}: ${dependency} ${parts.join('.')} is before ${minimum.join('.')} (${advisory})`]
    : []
}

/** Validate the dependency floor for GHSA-mrhx-c7xc-m3w5: bounded zod
 * containers must reject oversized inputs before per-element issue allocation. */
export function zodMemoryGateProblems(path, text) {
  return dependencyFloorProblems(
    path,
    text,
    'zod',
    ZOD_MEMORY_FIX,
    'oversized-container memory-exhaustion validation pattern'
  )
}

function sqlFragmentModule(file, specifier) {
  if (!specifier.startsWith('.')) return false
  const importer = posix.dirname(file.replaceAll('\\', '/'))
  return posix.normalize(posix.join(importer, specifier)) === 'apps/plane/src/sqlFragment.js'
}

function stripTypescriptWrapper(expression) {
  let current = expression
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function importedSqlFragments(file, sourceFile) {
  const imports = new Set()
  for (const statement of sourceFile.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !sqlFragmentModule(file, statement.moduleSpecifier.text) ||
      statement.importClause?.isTypeOnly
    ) {
      continue
    }
    const named = statement.importClause?.namedBindings
    if (!named || !ts.isNamedImports(named)) continue
    for (const element of named.elements) {
      if (!element.isTypeOnly && (element.propertyName ?? element.name).text === 'sqlFragment') {
        imports.add(element.name.text)
      }
    }
  }
  return imports
}

function approvedSqlFragmentReference(expression, imports) {
  return ts.isIdentifier(expression) && imports.has(expression.text)
}

function approvedSqlFragmentCall(expression, imports) {
  const unwrapped = stripTypescriptWrapper(expression)
  return (
    ts.isCallExpression(unwrapped) &&
    approvedSqlFragmentReference(stripTypescriptWrapper(unwrapped.expression), imports) &&
    unwrapped.arguments.length === 1
  )
}

function unapprovedInterpolationInTemplate(template, imports) {
  for (const span of template.templateSpans) {
    if (!approvedSqlFragmentCall(span.expression, imports)) return span.expression
  }
  return undefined
}

function unapprovedTemplateInterpolation(node, imports) {
  if (ts.isTemplateExpression(node)) return unapprovedInterpolationInTemplate(node, imports)
  if (ts.isTaggedTemplateExpression(node)) {
    if (ts.isTemplateExpression(node.template)) return node.template.templateSpans[0]?.expression
    return undefined
  }
  if (approvedSqlFragmentCall(node, imports)) return undefined
  if (ts.isObjectLiteralExpression(node)) {
    // node-postgres also accepts a query config object. Only its text field is
    // SQL; structured non-SQL query APIs may use the same method name with
    // arbitrary string fields in an object argument.
    for (const property of node.properties) {
      if (
        ts.isPropertyAssignment(property) &&
        (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
        property.name.text === 'text'
      ) {
        const found = unapprovedTemplateInterpolation(
          stripTypescriptWrapper(property.initializer),
          imports
        )
        if (found) return found
      }
    }
    return undefined
  }
  let found
  ts.forEachChild(node, (child) => {
    if (!found) found = unapprovedTemplateInterpolation(child, imports)
  })
  return found
}

function honoRequestReceiver(expression) {
  const receiver = stripTypescriptWrapper(expression)
  return (
    ts.isPropertyAccessExpression(receiver) &&
    receiver.name.text === 'req' &&
    ts.isIdentifier(receiver.expression) &&
    ['c', 'ctx'].includes(receiver.expression.text)
  )
}

function sqlQueryReceiver(expression) {
  // Hono's context request object has a query-param accessor with the same
  // method name. Every other query-shaped plane receiver is treated as a
  // potential SQL client so a new database handle name cannot bypass the gate.
  return !honoRequestReceiver(expression)
}

/**
 * Plane SQL may compose structural syntax (identifiers or fixed fragments),
 * but every interpolation in a query template must cross the audited
 * sqlFragment boundary. Bare interpolation is forbidden because the
 * provenance of every interpolated value otherwise has to be re-established
 * by a reviewer at each call site.
 */
export function sqlTemplateInterpolationFindings(path, text) {
  if (!path.startsWith('apps/plane/src/') || !path.endsWith('.ts')) return []
  const sourceFile = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const imports = importedSqlFragments(path, sourceFile)
  const findings = []

  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'query' &&
      sqlQueryReceiver(node.expression.expression)
    ) {
      const first = node.arguments[0]
      const template = first
        ? unapprovedTemplateInterpolation(stripTypescriptWrapper(first), imports)
        : undefined
      if (template) {
        const position = sourceFile.getLineAndCharacterOfPosition(template.getStart(sourceFile))
        findings.push(
          `SQL query text interpolates a value outside sqlFragment at line ${position.line + 1}; pass audited constant SQL fragments through sqlFragment`
        )
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return findings
}

/** Source patterns that must never appear in production server-side code. */
export function forbiddenFindings(path, text) {
  const findings = []
  if (
    path.startsWith('apps/plane/src/') &&
    /\.req\.(json|text|arrayBuffer|parseBody)\s*\(/.test(text)
  ) {
    findings.push(
      'direct Hono body parsing bypasses the streaming byte caps; use readBody/readJson'
    )
  }
  if (/\bshell\s*:\s*true\b/.test(text)) {
    findings.push('shell:true execution is forbidden; use argv-based spawn/execFile')
  }
  if (/\beval\s*\(|\bnew\s+Function\s*\(/.test(text) && !path.startsWith('apps/plane/src/mcp/')) {
    findings.push(
      'host JavaScript evaluation is forbidden outside the explicitly sandboxed MCP implementation'
    )
  }
  const childProcessImport = /import\s*\{([^}]+)\}\s*from\s*['"]node:child_process['"]/g
  for (const match of text.matchAll(childProcessImport)) {
    const names = match[1].split(',').map((name) => name.trim().split(/\s+as\s+/)[0])
    for (const forbidden of ['exec', 'execSync']) {
      if (names.includes(forbidden)) {
        findings.push(`${forbidden} uses a shell; use execFile/spawn with an argv array`)
      }
    }
  }
  if (/\bchild_process\.(?:exec|execSync)\s*\(/.test(text)) {
    findings.push('child_process.exec uses a shell; use execFile/spawn with an argv array')
  }
  findings.push(...sqlTemplateInterpolationFindings(path, text))
  return findings
}

export function scanReleaseSecurity(root = repoRoot) {
  const problems = []
  for (const requirement of requiredTokens) {
    const path = join(root, requirement.file)
    let text
    try {
      text = readFileSync(path, 'utf8')
    } catch {
      problems.push(`${requirement.file}: missing required security boundary file`)
      continue
    }
    for (const token of missingRequiredTokens(text, requirement.tokens)) {
      problems.push(
        `${requirement.file}: missing invariant ${JSON.stringify(token)} — ${requirement.why}`
      )
    }
  }

  for (const file of ['apps/plane/package.json', 'packages/control/package.json']) {
    let text
    try {
      text = readFileSync(join(root, file), 'utf8')
    } catch {
      problems.push(`${file}: missing package manifest for the zod memory-CVE floor check`)
      continue
    }
    problems.push(...zodMemoryGateProblems(file, text))
    if (file === 'apps/plane/package.json') {
      problems.push(
        ...dependencyFloorProblems(
          file,
          text,
          '@hono/node-server',
          HONO_STATIC_MIDDLEWARE_FIX,
          'static-path middleware bypass fix floor'
        )
      )
    }
  }

  for (const base of ['apps', 'packages/control/src', 'packages/runner-core/src']) {
    const basePath = join(root, base)
    if (!existsSync(basePath)) continue
    for (const file of walk(basePath)) {
      const rel = relative(root, file)
      const text = readFileSync(file, 'utf8')
      for (const finding of forbiddenFindings(rel, text)) problems.push(`${rel}: ${finding}`)
    }
  }
  return problems
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (isMain) {
  const problems = scanReleaseSecurity()
  if (problems.length) {
    console.error(
      `release security static gate failed (${problems.length} problem${problems.length === 1 ? '' : 's'}):`
    )
    for (const problem of problems) console.error(`- ${problem}`)
    process.exit(1)
  }
  console.log(
    `OK: release security static invariants hold (${requiredTokens.length} guarded boundaries)`
  )
}
