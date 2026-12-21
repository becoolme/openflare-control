import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'

const files = [
  'ci',
  'release-security',
  'release-matrix',
  'release-images',
  'release-npm',
  'release-publish-npm',
]
const load = () =>
  Object.fromEntries(
    files.map((name) => [
      name,
      parse(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8')),
    ])
  )
const NPM_PUBLISH_WORKFLOW_PIN =
  'becoolme/openflare-control/.github/workflows/release-publish-npm.yml@710374e23e714f173685ea7e30764c1f8ccb0178'
const commands = (job) => (job.steps ?? []).map((s) => s.run ?? '').join('\n')
const stepWithCommand = (job, command) => (job.steps ?? []).find((s) => s.run === command)
const needs = (job) => [job.needs ?? []].flat()
function mandatory(job, label, allowedIf) {
  assert.ok(job, `${label} missing`)
  // A job either has no condition at all, or exactly the one ref guard the
  // caller passed in (npm publication is main-only, #828). Any other
  // condition could silently skip the gate or the publication admission.
  assert.equal(job.if, allowedIf, `${label} must not be conditional`)
  assert.equal(job['continue-on-error'], undefined, `${label} must block failures`)
}
function checkPolicy(workflows) {
  const ci = workflows.ci
  assert.ok(
    commands(ci.jobs.quality).includes('pnpm check:contract-matrix'),
    'daily schema/catalog/structure checks required'
  )
  mandatory(ci.jobs.control, 'control contract job')
  mandatory(
    stepWithCommand(ci.jobs.control, 'pnpm check:contract-wire-replay'),
    'contract wire replay step'
  )
  for (const job of Object.values(ci.jobs)) {
    assert.notEqual(
      job.uses,
      './.github/workflows/release-matrix.yml',
      'daily CI must not call full matrix'
    )
    assert.notEqual(
      job.uses,
      './.github/workflows/release-security.yml',
      'daily CI must not call release gate'
    )
    assert.doesNotMatch(
      commands(job),
      /pnpm test:contract-bindings|pnpm test:contract-metrics|contract-matrix-integrated\.mjs --require/,
      'daily CI must not run full real matrix'
    )
  }
  const matrix = workflows['release-matrix']
  assert.deepEqual(
    Object.keys(matrix.on).sort(),
    ['workflow_call', 'workflow_dispatch'],
    'full matrix is release-call-or-manual-only'
  )
  assert.deepEqual(matrix.permissions, { contents: 'read' }, 'matrix token must be read-only')
  const real = matrix.jobs['e2e-all-in-one']
  mandatory(real, 'real resource matrix')
  const sourceCheckout = real.steps.find((s) => s.uses?.startsWith('actions/checkout@'))
  assert.ok(sourceCheckout, 'source checkout required')
  assert.equal(
    sourceCheckout.with?.ref,
    '${{ inputs.source_sha || github.sha }}',
    'checkout must use the validated source commit threaded from the caller (empty for standalone dispatch)'
  )
  // Every first-party checkout in the gate and the matrix must test the
  // threaded source commit; the only exception is the pinned Runtime
  // checkout, which names its own repository and revision file.
  for (const [fileLabel, fileWorkflow] of [
    ['release-security', workflows['release-security']],
    ['release-matrix', matrix],
  ]) {
    for (const [jobName, job] of Object.entries(fileWorkflow.jobs)) {
      if (job.uses) continue
      for (const step of job.steps ?? []) {
        if (!step.uses?.startsWith('actions/checkout@')) continue
        if (step.with?.repository === 'becoolme/openflare') continue
        assert.match(
          step.with?.ref ?? '',
          /inputs\.source_sha/,
          `${fileLabel}.${jobName} checkout must use the threaded source commit`
        )
      }
    }
  }
  assert.equal(sourceCheckout.with?.repository, undefined, 'checkout must use caller repository')
  assert.doesNotMatch(
    JSON.stringify(matrix),
    /secrets\.|secrets:|secrets\s*=/,
    'standalone tests must not consume publishing secrets'
  )
  const steps = commands(real)
  for (const job of Object.values(matrix.jobs)) {
    assert.equal(job.permissions, undefined, 'matrix must not widen token permissions')
    assert.equal(job.uses, undefined, 'test job must not call a publishing workflow')
    assert.doesNotMatch(
      commands(job),
      /\bgh\s+(release|workflow\s+run|api)\b|\b(?:npm|pnpm)\s+[^\n]*\bpublish\b|\bdocker\s+(?:push|[^\n]*--push)\b|(?:cut-release\.mjs|scripts\/release\/(?!openflare-cli-lock\.env\b))/,
      'standalone matrix must not publish or dispatch another workflow'
    )
    for (const step of job.steps ?? []) {
      assert.notEqual(step.with?.push, true, 'matrix actions must not push images')
      assert.ok(
        !step.uses?.startsWith('./.github/workflows/'),
        'matrix must not call a release workflow'
      )
    }
  }
  for (const command of [
    'pnpm check:contract-matrix',
    'pnpm test:contract-bindings',
    'pnpm test:contract-metrics',
    'node scripts/contract-matrix-integrated.mjs --require',
    'node scripts/e2e-all-in-one.mjs',
    'node scripts/e2e-d1-failover-docker.mjs',
  ]) {
    assert.ok(steps.includes(command), `release matrix must retain ${command}`)
  }
  for (const step of real.steps.filter((s) => s.name?.startsWith('Real ')))
    mandatory(step, step.name)
  const buildNetwork = matrix.jobs['e2e-build-network']
  mandatory(buildNetwork, 'real build-network matrix')
  for (const [name, flag, command] of [
    [
      'Real build-network egress matrix',
      'OF_BUILD_NETWORK_INTEGRATION',
      'pnpm --filter openflare-build-runner exec node --test test/networkPolicy.integration.test.mjs',
    ],
    [
      'Real git-build network egress matrix',
      'OF_GIT_BUILD_NETWORK_INTEGRATION',
      'pnpm --filter openflare-git-runner exec node --test test/networkPolicy.integration.test.mjs',
    ],
  ]) {
    const step = buildNetwork.steps.find((s) => s.name === name)
    mandatory(step, name)
    assert.equal(step.env?.[flag], '1', `${name} must enable its real Docker gate`)
    assert.equal(step.run, command, `${name} must run the production network-policy integration`)
  }
  assert.ok(
    real.steps.some((s) => s.name === 'Verify the exact Runtime source pin'),
    'release must verify Runtime identity'
  )
  assert.ok(
    real.steps.some((s) => s.name === 'Record matrix image identities'),
    'release must record image identity'
  )
  assert.ok(
    real.steps.some(
      (s) =>
        s.uses?.startsWith('actions/upload-artifact@') && s.with.name === 'contract-matrix-real'
    ),
    'release reports required'
  )
  assert.ok(
    real.steps.some((s) => s.if === 'always()' && s.run === 'docker compose down -v'),
    'release cleanup required'
  )
  // The real build-pipeline lane (#495) is part of the same blocking
  // matrix: it must stay unconditional, verify the exact Runtime source
  // it builds the cell images from, run the pipeline script against the
  // full builds-profile stack, and clean its compose project up.
  const pipeline = matrix.jobs['e2e-build-pipeline']
  mandatory(pipeline, 'real build pipeline e2e')
  assert.ok(
    commands(pipeline).includes('node scripts/e2e-build-pipeline.mjs'),
    'build pipeline lane must run the pipeline e2e script'
  )
  assert.ok(
    commands(pipeline).includes('node scripts/e2e-build-fixtures.mjs'),
    'build pipeline lane must run the framework fixture e2e script'
  )
  // Issue #2278 regression coverage: the real lane exercises the installer
  // bare-host registry form, including the in-network HTTPS default port,
  // rather than only the legacy host:5000 shape. dockerd's default-port
  // certs.d directory and the lane-only loopback 443 publish must move with
  // that endpoint shape.
  assert.equal(pipeline.env.PLANE_BUILD_REGISTRY_HOST, 'registry.openflare.test')
  assert.equal(
    pipeline.env.PLANE_BUILD_REGISTRY_HOSTNAME,
    'registry.openflare.test',
    'the lane must keep the installer-generated bare-name alias wiring'
  )
  assert.equal(pipeline.env.BUILD_PIPELINE_REGISTRY_HOST, 'registry.openflare.test')
  assert.match(
    commands(pipeline),
    /certs\.d\/registry\.openflare\.test\/ca\.crt/,
    'bare-host lane must configure dockerd default-port registry trust'
  )
  assert.doesNotMatch(
    commands(pipeline),
    /certs\.d\/registry\.openflare\.test:5000/,
    'bare-host lane must not configure only the legacy explicit-port registry trust'
  )
  const buildPipelineOverlay = parse(
    readFileSync(
      new URL('../../.github/docker-compose.build-pipeline.yml', import.meta.url),
      'utf8'
    )
  )
  assert.ok(
    (buildPipelineOverlay.services?.['build-registry']?.ports ?? []).includes('127.0.0.1:443:443'),
    'bare-host lane must publish the shim on loopback 443 for the host-network cell'
  )
  assert.match(
    pipeline.env.COMPOSE_PROFILES,
    /(?:^|,)gitdeploy(?:,|$)/,
    'framework fixture lane must start the real git-runner'
  )
  assert.ok(
    (pipeline.steps ?? []).some(
      (s) => s.uses?.startsWith('actions/checkout@') && s.with?.repository === 'becoolme/openflare'
    ),
    'build pipeline lane must checkout the pinned Runtime source'
  )
  assert.ok(
    (pipeline.steps ?? []).some((s) => s.if === 'always()' && s.run === 'docker compose down -v'),
    'build pipeline lane cleanup required'
  )
  // The container-metrics lane (#1706) is the evidence lane for the
  // standalone-container cgroup series: it must stay unconditional and
  // blocking, run the metric matrix strictly (no local-gate fallback
  // that tolerates the blocked Container prerequisite), provide the
  // gVisor standalone runtime and a digest-pinned HTTP container image,
  // preserve the report, and clean its compose project up.
  const containerMetrics = matrix.jobs['e2e-container-metrics']
  mandatory(containerMetrics, 'real container metric matrix')
  assert.ok(
    (containerMetrics.steps ?? []).some((s) => s.run === 'pnpm test:contract-metrics'),
    'container metrics lane must run the metric matrix as its own strict step'
  )
  assert.doesNotMatch(
    commands(containerMetrics),
    /check-local-metric-report/,
    'container metrics lane must not fall back to the local gate that allows a blocked Container prerequisite'
  )
  assert.match(
    containerMetrics.env.COMPOSE_FILE,
    /docker-compose\.all-in-one\.standalone-containers\.yml/,
    'container metrics lane must start the standalone-containers overlay'
  )
  assert.equal(
    containerMetrics.env.OPENFLARE_ENABLE_STANDALONE_CONTAINERS,
    '1',
    'container metrics lane must enable standalone containers'
  )
  assert.equal(
    containerMetrics.env.OF_STANDALONE_RUNTIME,
    'runsc',
    'container metrics lane must run standalone containers under gVisor'
  )
  assert.match(
    containerMetrics.env.CONTRACT_CONTAINER_IMAGE ?? '',
    /^nginx@sha256:[0-9a-f]{64}$/,
    'container metrics lane must provide a digest-pinned HTTP container image'
  )
  assert.match(
    commands(containerMetrics),
    /runsc install/,
    'container metrics lane must register the gVisor runtime with dockerd'
  )
  assert.ok(
    (containerMetrics.steps ?? []).some(
      (s) =>
        s.uses?.startsWith('actions/upload-artifact@') && s.with.name === 'container-metrics-real'
    ),
    'container metrics lane must preserve its metric report as evidence'
  )
  assert.ok(
    (containerMetrics.steps ?? []).some((s) => s.run?.includes('docker compose up -d --wait')),
    'container metrics lane must wait for the stack to become healthy before the metric run'
  )
  assert.doesNotMatch(
    commands(containerMetrics),
    /docker compose up -d --wait[^\\n]*plane-loopback/,
    'container metrics wait must not name plane-loopback, which the containers overlay retires in host-network mode'
  )
  assert.ok(
    (containerMetrics.steps ?? []).some(
      (s) => s.if === 'always()' && s.run === 'docker compose down -v'
    ),
    'container metrics lane cleanup required'
  )
  const gate = workflows['release-security'].jobs['resource-matrix']
  mandatory(gate, 'release matrix caller')
  assert.equal(gate.uses, './.github/workflows/release-matrix.yml')
  for (const [name, target, allowedIf] of [
    ['release-images', 'prepare', undefined],
    // npm publication is main-only (#828): the exact ref guard is the one
    // condition the gate and admission jobs may carry, and the dedicated
    // release-authorization policy test pins it.
    ['release-publish-npm', 'publish', "github.ref == 'refs/heads/main'"],
  ]) {
    const publisher = workflows[name]
    assert.equal(
      publisher.on.workflow_run,
      undefined,
      'publishers must not follow standalone matrix completion'
    )
    assert.equal(
      publisher.on.repository_dispatch,
      undefined,
      'publishers must not consume matrix dispatch events'
    )
    mandatory(publisher.jobs.security, `${name} gate`, allowedIf)
    assert.equal(publisher.jobs.security.uses, './.github/workflows/release-security.yml')
    mandatory(publisher.jobs[target], `${name} publication admission`, allowedIf)
    assert.ok(needs(publisher.jobs[target]).includes('security'), `${name} must wait for full gate`)
  }
  // The npm dispatcher is a thin caller: it must reference the publish
  // workflow at an immutable commit so a later default-branch change cannot
  // silently replace the gate and publish guards.
  const dispatcher = workflows['release-npm'].jobs.publish
  assert.equal(
    dispatcher.uses,
    NPM_PUBLISH_WORKFLOW_PIN,
    'npm dispatcher must call the publish workflow pinned to a full commit SHA'
  )
  assert.equal(dispatcher.if, "github.ref == 'refs/heads/main'", 'npm dispatcher must be main-only')
}

test('daily CI keeps fast checks and release publication waits for full real matrices', () =>
  checkPolicy(load()))

for (const [name, mutate, message] of [
  [
    'real matrix reintroduced to daily CI',
    (w) => {
      w.ci.jobs.accidental = { steps: [{ run: 'pnpm test:contract-bindings' }] }
    },
    /daily CI must not run/,
  ],
  [
    'release gate removed',
    (w) => {
      delete w['release-security'].jobs['resource-matrix']
    },
    /release matrix caller missing/,
  ],
  [
    'conditional release gate',
    (w) => {
      w['release-security'].jobs['resource-matrix'].if = 'false'
    },
    /must not be conditional/,
  ],
  [
    'advisory release gate',
    (w) => {
      w['release-security'].jobs['resource-matrix']['continue-on-error'] = true
    },
    /must block failures/,
  ],
  [
    'npm publication bypass',
    (w) => {
      delete w['release-publish-npm'].jobs.publish.needs
    },
    /must wait for full gate/,
  ],
  [
    'image publication bypass',
    (w) => {
      delete w['release-images'].jobs.prepare.needs
    },
    /must wait for full gate/,
  ],
  [
    'real test removed',
    (w) => {
      w['release-matrix'].jobs['e2e-all-in-one'].steps = w['release-matrix'].jobs[
        'e2e-all-in-one'
      ].steps.filter((s) => s.run !== 'pnpm test:contract-bindings')
    },
    /must retain pnpm test:contract-bindings/,
  ],
  [
    'unexpected daily trigger',
    (w) => {
      w['release-matrix'].on.pull_request = null
    },
    /release-call-or-manual-only/,
  ],
  [
    'manual trigger removed',
    (w) => {
      delete w['release-matrix'].on.workflow_dispatch
    },
    /release-call-or-manual-only/,
  ],
  [
    'selected ref overridden',
    (w) => {
      w['release-matrix'].jobs['e2e-all-in-one'].steps[0].with = { ref: 'main' }
    },
    /validated source commit/,
  ],
  [
    'matrix lane checkout not pinned to the source commit',
    (w) => {
      delete w['release-matrix'].jobs['e2e-build-network'].steps[0].with.ref
    },
    /checkout must use the threaded source commit/,
  ],
  [
    'security lane checkout not pinned to the source commit',
    (w) => {
      delete w['release-security'].jobs['static-invariants'].steps[0].with.ref
    },
    /checkout must use the threaded source commit/,
  ],
  [
    'publishing permissions added',
    (w) => {
      w['release-matrix'].permissions.packages = 'write'
    },
    /matrix token must be read-only/,
  ],
  [
    'publishing command added',
    (w) => {
      w['release-matrix'].jobs['e2e-all-in-one'].steps.push({ run: 'gh release create v1.2.3' })
    },
    /must not publish or dispatch/,
  ],
  [
    'release script run from a matrix job',
    (w) => {
      w['release-matrix'].jobs['e2e-all-in-one'].steps.push({
        run: 'node scripts/release/resolve-openflare-cli-pin.mjs --require-fetchable',
      })
    },
    /must not publish or dispatch/,
  ],
  [
    'publishing workflow called',
    (w) => {
      w['release-matrix'].jobs['e2e-all-in-one'].steps.push({
        uses: './.github/workflows/release-images.yml',
      })
    },
    /must not call a release workflow/,
  ],
  [
    'publisher follows manual test completion',
    (w) => {
      w['release-images'].on.workflow_run = {
        workflows: ['Release resource matrix'],
        types: ['completed'],
      }
    },
    /must not follow standalone matrix completion/,
  ],
  [
    'separate publisher job with write permission added',
    (w) => {
      w['release-matrix'].jobs.publisher = {
        permissions: { packages: 'write' },
        steps: [{ run: 'docker push example/image:tag' }],
      }
    },
    /matrix must not widen token permissions/,
  ],
  [
    'separate publisher job without extra permission added',
    (w) => {
      w['release-matrix'].jobs.publisher = { steps: [{ run: 'gh release create v1.2.3' }] }
    },
    /must not publish or dispatch/,
  ],
  [
    'build pipeline lane removed',
    (w) => {
      delete w['release-matrix'].jobs['e2e-build-pipeline']
    },
    /real build pipeline e2e missing/,
  ],
  [
    'build pipeline lane made conditional',
    (w) => {
      w['release-matrix'].jobs['e2e-build-pipeline'].if = 'false'
    },
    /real build pipeline e2e must not be conditional/,
  ],
  [
    'fast catalog check removed',
    (w) => {
      w.ci.jobs.quality.steps = w.ci.jobs.quality.steps.filter(
        (s) => s.run !== 'pnpm check:contract-matrix'
      )
    },
    /daily schema\/catalog\/structure checks required/,
  ],
  [
    'wire replay removed',
    (w) => {
      w.ci.jobs.control.steps = w.ci.jobs.control.steps.filter(
        (s) => s.run !== 'pnpm check:contract-wire-replay'
      )
    },
    /contract wire replay step missing/,
  ],
  [
    'wire replay made advisory',
    (w) => {
      stepWithCommand(w.ci.jobs.control, 'pnpm check:contract-wire-replay')['continue-on-error'] =
        true
    },
    /contract wire replay step must block failures/,
  ],
  [
    'container metrics lane removed',
    (w) => {
      delete w['release-matrix'].jobs['e2e-container-metrics']
    },
    /real container metric matrix missing/,
  ],
  [
    'container metrics lane made conditional',
    (w) => {
      w['release-matrix'].jobs['e2e-container-metrics'].if = 'false'
    },
    /real container metric matrix must not be conditional/,
  ],
  [
    'container metrics lane weakened to the local report gate',
    (w) => {
      const job = w['release-matrix'].jobs['e2e-container-metrics']
      job.steps = job.steps.map((s) =>
        s.run === 'pnpm test:contract-metrics'
          ? {
              ...s,
              run: 'pnpm test:contract-metrics || node scripts/check-local-metric-report.mjs',
            }
          : s
      )
    },
    /must run the metric matrix as its own strict step|must not fall back to the local gate/,
  ],
  [
    'container metrics lane drops the standalone overlay',
    (w) => {
      w['release-matrix'].jobs['e2e-container-metrics'].env.COMPOSE_FILE =
        'docker-compose.all-in-one.yml:docker-compose.all-in-one.dev.yml'
    },
    /must start the standalone-containers overlay/,
  ],
  [
    'container metrics lane leaves the container image unpinned',
    (w) => {
      w['release-matrix'].jobs['e2e-container-metrics'].env.CONTRACT_CONTAINER_IMAGE =
        'nginx:latest'
    },
    /digest-pinned HTTP container image/,
  ],
  [
    'container metrics lane drops the stack health wait',
    (w) => {
      const job = w['release-matrix'].jobs['e2e-container-metrics']
      job.steps = job.steps.filter((s) => !s.run?.includes('docker compose up -d --wait'))
    },
    /must wait for the stack to become healthy/,
  ],
]) {
  test(`policy rejects ${name}`, () => {
    const workflows = load()
    mutate(workflows)
    assert.throws(() => checkPolicy(workflows), message)
  })
}
