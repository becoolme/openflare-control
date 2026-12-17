import {
  GO_BASE_IMAGE_DEFAULT_VERSION,
  NODE_BASE_IMAGE_DEFAULT_VERSION,
  PYTHON_BASE_IMAGE_DEFAULT_VERSION,
  goBaseImageReference,
  goRuntimeBaseImageReference,
  nginxRuntimeBaseImageReference,
  nodeBaseImageReference,
  pinnedBaseImageReference,
  pythonBaseImageReference,
  findBaseImagePin,
} from './baseImages.js'
import {
  APP_BUILD_TEMPLATE_VERSION,
  type AppBaseImagePin,
  type AppBuildDetection,
  type AppBuildOverrides,
  type AppFramework,
  type AppOutputMode,
  type RenderedAppDockerfile,
} from './types.js'
import { validAppRelativePath } from './validate.js'

const DEFAULT_PORTS: Record<AppFramework, number> = {
  nuxt: 3000,
  next: 3000,
  sveltekit: 3000,
  astro: 4321,
  'vite-spa': 8080,
  cra: 8080,
  angular: 8080,
  node: 3000,
  python: 8000,
  go: 8080,
  static: 8080,
}

const DEFAULT_NODE_VERSION = NODE_BASE_IMAGE_DEFAULT_VERSION
const DEFAULT_PYTHON_VERSION = PYTHON_BASE_IMAGE_DEFAULT_VERSION
const DEFAULT_GO_VERSION = GO_BASE_IMAGE_DEFAULT_VERSION
const DEFAULT_OUTPUT_DIRS: Record<AppFramework, string> = {
  nuxt: '.output',
  next: '.next',
  sveltekit: 'build',
  astro: 'dist',
  'vite-spa': 'dist',
  cra: 'build',
  angular: 'dist',
  node: '.',
  python: '.',
  go: '.',
  static: '.',
}

interface RenderState {
  readonly framework: AppFramework
  readonly outputMode: AppOutputMode
  readonly runtimeVersion: string
  readonly port: number
  readonly install: string | null
  readonly build: string | null
  readonly start: string | null
  readonly outputDir: string
  readonly packageManager: AppBuildDetection['packageManager']
  readonly packageManagerVersion: string | null
  readonly manifestFiles: readonly string[]
  readonly hasPublicDir: boolean
  readonly buildArgs: Readonly<Record<string, string>>
  readonly pinnedBaseImage: (image: string) => string
}

function lines(values: readonly string[]): string {
  return `${values.join('\n').replace(/\n+$/, '')}\n`
}

function argLines(args: Readonly<Record<string, string>>): string[] {
  return Object.keys(args)
    .sort()
    .map((name) => `ARG ${name}`)
}

/**
 * Corepack left the Node.js distribution in Node 25, so the official images
 * for those releases no longer ship it. Generated builds install this pinned
 * release first; older images keep the bundled one.
 */
export const APP_BUILD_COREPACK_VERSION = '0.37.0'
const FIRST_NODE_WITHOUT_COREPACK = 25

function corepackSetup(state: RenderState): string[] {
  const major = Number.parseInt(state.runtimeVersion, 10)
  const install =
    Number.isInteger(major) && major >= FIRST_NODE_WITHOUT_COREPACK
      ? [`RUN npm install --global --no-audit --no-fund corepack@${APP_BUILD_COREPACK_VERSION}`]
      : []
  return [...install, 'RUN corepack enable']
}

function packageManagerSetup(state: RenderState): string[] {
  if (state.packageManager === 'npm' || state.packageManager === null) return []
  const version =
    state.packageManagerVersion ?? (state.packageManager === 'pnpm' ? '9.15.3' : '1.22.22')
  if (state.packageManager === 'pnpm')
    return [
      'ENV PNPM_HOME="/pnpm"',
      'ENV PATH="$PNPM_HOME:$PATH"',
      ...corepackSetup(state),
      `RUN corepack prepare pnpm@${version} --activate`,
    ]
  return [...corepackSetup(state), `RUN corepack prepare yarn@${version} --activate`]
}

function manifestCopy(state: RenderState): string {
  if (!state.manifestFiles.length) return 'COPY . .'
  return `COPY ${state.manifestFiles.join(' ')} ./`
}

function pruneCommand(state: RenderState): string {
  if (state.packageManager === 'pnpm') return 'pnpm prune --prod'
  if (state.packageManager === 'yarn')
    return state.packageManagerVersion && Number(state.packageManagerVersion.split('.')[0]) >= 2
      ? 'yarn workspaces focus --all --production'
      : 'yarn install --production --ignore-scripts --prefer-offline'
  return 'npm prune --omit=dev'
}

function shellCommand(command: string): string {
  return `CMD ["sh", "-c", ${JSON.stringify(`exec ${command}`)}]`
}

function runtimePackageManagerSetup(state: RenderState): string[] {
  return state.start && /\b(?:pnpm|yarn)\b/.test(state.start) ? packageManagerSetup(state) : []
}

function nodeBase(state: RenderState): string {
  return state.pinnedBaseImage(nodeBaseImageReference(state.runtimeVersion))
}

function nodeInstallStages(state: RenderState, withProductionPrune: boolean): string[] {
  const base = nodeBase(state)
  return [
    `FROM ${base} AS deps`,
    ...argLines(state.buildArgs),
    'ENV NODE_ENV=development',
    ...packageManagerSetup(state),
    'WORKDIR /app',
    manifestCopy(state),
    `RUN ${state.install ?? 'npm install'}`,
    '',
    'FROM deps AS build',
    'ENV NODE_ENV=production',
    ...argLines(state.buildArgs),
    'COPY . .',
    ...(state.build ? [`RUN ${state.build}`] : []),
    ...(withProductionPrune ? [`RUN ${pruneCommand(state)}`] : []),
  ]
}

function nuxtDockerfile(state: RenderState): string {
  const base = nodeBase(state)
  return lines([
    '# syntax=docker/dockerfile:1',
    '',
    ...nodeInstallStages(state, false),
    '',
    `FROM ${base} AS runtime`,
    'ENV NODE_ENV=production',
    'ENV NITRO_HOST=0.0.0.0',
    `ENV PORT=${state.port}`,
    'WORKDIR /app',
    `COPY --chown=node:node --from=build /app/${state.outputDir} ./${state.outputDir}`,
    'USER node',
    `EXPOSE ${state.port}`,
    shellCommand(state.start ?? `node ${state.outputDir}/server/index.mjs`),
  ])
}

function nextDockerfile(state: RenderState): string {
  const base = nodeBase(state)
  const output = state.outputDir
  if (state.outputMode === 'standalone') {
    return lines([
      '# syntax=docker/dockerfile:1',
      '',
      ...nodeInstallStages(state, false),
      '',
      `FROM ${base} AS runtime`,
      'ENV NODE_ENV=production',
      'ENV HOSTNAME=0.0.0.0',
      `ENV PORT=${state.port}`,
      'WORKDIR /app',
      `COPY --chown=node:node --from=build /app/${output}/standalone ./`,
      `COPY --chown=node:node --from=build /app/${output}/static ./${output}/static`,
      ...(state.hasPublicDir ? ['COPY --chown=node:node --from=build /app/public ./public'] : []),
      'USER node',
      `EXPOSE ${state.port}`,
      shellCommand(state.start ?? 'node server.js'),
    ])
  }
  return lines([
    '# syntax=docker/dockerfile:1',
    '',
    ...nodeInstallStages(state, true),
    '',
    `FROM ${base} AS runtime`,
    ...runtimePackageManagerSetup(state),
    'ENV NODE_ENV=production',
    'ENV HOSTNAME=0.0.0.0',
    `ENV PORT=${state.port}`,
    'WORKDIR /app',
    'COPY --chown=node:node --from=build /app ./',
    'USER node',
    `EXPOSE ${state.port}`,
    shellCommand(state.start ?? 'npx --no-install next start'),
  ])
}

function sveltekitDockerfile(state: RenderState): string {
  const base = nodeBase(state)
  return lines([
    '# syntax=docker/dockerfile:1',
    '',
    ...nodeInstallStages(state, true),
    '',
    `FROM ${base} AS runtime`,
    'ENV NODE_ENV=production',
    'ENV HOST=0.0.0.0',
    `ENV PORT=${state.port}`,
    'WORKDIR /app',
    `COPY --chown=node:node --from=build /app/${state.outputDir} ./${state.outputDir}`,
    'COPY --chown=node:node --from=build /app/node_modules ./node_modules',
    'COPY --chown=node:node --from=build /app/package.json ./package.json',
    'USER node',
    `EXPOSE ${state.port}`,
    shellCommand(state.start ?? `node ${state.outputDir}`),
  ])
}

function astroNodeDockerfile(state: RenderState): string {
  const base = nodeBase(state)
  return lines([
    '# syntax=docker/dockerfile:1',
    '',
    ...nodeInstallStages(state, true),
    '',
    `FROM ${base} AS runtime`,
    'ENV NODE_ENV=production',
    'ENV HOST=0.0.0.0',
    `ENV PORT=${state.port}`,
    'WORKDIR /app',
    `COPY --chown=node:node --from=build /app/${state.outputDir} ./${state.outputDir}`,
    'COPY --chown=node:node --from=build /app/node_modules ./node_modules',
    'COPY --chown=node:node --from=build /app/package.json ./package.json',
    'USER node',
    `EXPOSE ${state.port}`,
    shellCommand(state.start ?? `node ${state.outputDir}/server/entry.mjs`),
  ])
}

function nodeServerDockerfile(state: RenderState): string {
  const base = nodeBase(state)
  return lines([
    '# syntax=docker/dockerfile:1',
    '',
    ...nodeInstallStages(state, true),
    '',
    `FROM ${base} AS runtime`,
    ...runtimePackageManagerSetup(state),
    'ENV NODE_ENV=production',
    'ENV HOST=0.0.0.0',
    `ENV PORT=${state.port}`,
    'WORKDIR /app',
    'COPY --chown=node:node --from=build /app ./',
    'USER node',
    `EXPOSE ${state.port}`,
    shellCommand(state.start ?? 'node index.js'),
  ])
}

function nginxRuntime(state: RenderState, copySource: string, fromBuild: boolean): string[] {
  return [
    `FROM ${state.pinnedBaseImage(nginxRuntimeBaseImageReference())} AS runtime`,
    `ENV PORT=${state.port}`,
    fromBuild
      ? `COPY --from=build ${copySource} /usr/share/nginx/html/`
      : `COPY ${copySource} /usr/share/nginx/html/`,
    "RUN mkdir -p /etc/nginx/templates && printf '%s\\n' \\",
    "  'server {' \\",
    "  '    listen 0.0.0.0:${PORT};' \\",
    "  '    server_name _;' \\",
    "  '    root /usr/share/nginx/html;' \\",
    "  '    index index.html;' \\",
    "  '    location / {' \\",
    "  '        try_files $uri $uri/ /index.html;' \\",
    "  '    }' \\",
    "  '}' \\",
    '  > /etc/nginx/templates/default.conf.template',
    'USER 101',
    `EXPOSE ${state.port}`,
  ]
}

function spaDockerfile(state: RenderState): string {
  return lines([
    '# syntax=docker/dockerfile:1',
    '',
    ...nodeInstallStages(state, false),
    '',
    ...nginxRuntime(state, `/app/${state.outputDir}`, true),
  ])
}

function staticDockerfile(state: RenderState): string {
  const source = state.outputDir === '.' ? '.' : state.outputDir
  return lines(['# syntax=docker/dockerfile:1', '', ...nginxRuntime(state, source, false)])
}

function pythonDockerfile(state: RenderState): string {
  const base = state.pinnedBaseImage(pythonBaseImageReference(state.runtimeVersion))
  const hasRequirements = state.manifestFiles.includes('requirements.txt')
  const hasPyproject = state.manifestFiles.includes('pyproject.toml')
  return lines([
    '# syntax=docker/dockerfile:1',
    '',
    `FROM ${base} AS build`,
    ...argLines(state.buildArgs),
    'ENV VIRTUAL_ENV=/opt/venv',
    'RUN python -m venv "$VIRTUAL_ENV"',
    'ENV PATH="$VIRTUAL_ENV/bin:$PATH"',
    'WORKDIR /app',
    ...(hasRequirements
      ? ['COPY requirements.txt ./', 'RUN pip install --no-cache-dir -r requirements.txt']
      : []),
    ...(hasPyproject ? ['COPY . .', 'RUN pip install --no-cache-dir .'] : []),
    '',
    `FROM ${base} AS runtime`,
    'ENV PYTHONDONTWRITEBYTECODE=1',
    'ENV PYTHONUNBUFFERED=1',
    'ENV VIRTUAL_ENV=/opt/venv',
    'ENV PATH="$VIRTUAL_ENV/bin:$PATH"',
    'ENV HOME=/app',
    `ENV PORT=${state.port}`,
    'WORKDIR /app',
    'COPY --from=build /opt/venv /opt/venv',
    'COPY --chown=10001:10001 . /app',
    'USER 10001:10001',
    `EXPOSE ${state.port}`,
    shellCommand(state.start ?? 'python main.py'),
  ])
}

function goDockerfile(state: RenderState): string {
  const hasGoSum = state.manifestFiles.includes('go.sum')
  return lines([
    '# syntax=docker/dockerfile:1',
    '',
    `FROM ${state.pinnedBaseImage(goBaseImageReference(state.runtimeVersion))} AS build`,
    ...argLines(state.buildArgs),
    'ENV CGO_ENABLED=0',
    'WORKDIR /src',
    hasGoSum ? 'COPY go.mod go.sum ./' : 'COPY go.mod ./',
    'RUN go mod download',
    'COPY . .',
    `RUN ${state.build ?? 'go build -trimpath -ldflags="-s -w" -o /out/app .'}`,
    '',
    `FROM ${state.pinnedBaseImage(goRuntimeBaseImageReference())} AS runtime`,
    'ENV HOST=0.0.0.0',
    `ENV PORT=${state.port}`,
    'WORKDIR /app',
    'COPY --from=build /out/app /app/app',
    'USER 65532:65532',
    `EXPOSE ${state.port}`,
    shellCommand(state.start ?? '/app/app'),
  ])
}

function runtimeVersionFor(
  framework: AppFramework,
  detection: AppBuildDetection,
  overrides: AppBuildOverrides
): string {
  if (overrides.runtimeVersion) return overrides.runtimeVersion
  if (detection.runtimeVersion) return detection.runtimeVersion
  if (framework === 'python') return DEFAULT_PYTHON_VERSION
  if (framework === 'go') return DEFAULT_GO_VERSION
  return DEFAULT_NODE_VERSION
}

/**
 * Render the versioned Dockerfile for a detection.
 *
 * Overrides are applied before rendering, so the output is a pure function of
 * the detection, overrides and build arguments.
 */
export function renderAppDockerfile(
  detection: AppBuildDetection,
  overrides: AppBuildOverrides = {},
  buildArgs: Readonly<Record<string, string>> = {}
): RenderedAppDockerfile {
  const framework = detection.framework
  if (!framework) throw new Error('cannot render a Dockerfile without a detected framework')

  const outputDir = overrides.outputDir ?? detection.outputDir ?? DEFAULT_OUTPUT_DIRS[framework]
  if (!validAppRelativePath(outputDir, true)) {
    throw new Error(
      `outputDir must be a relative path inside the app root: ${JSON.stringify(outputDir)}`
    )
  }

  const baseImages: AppBaseImagePin[] = []
  const pinnedBaseImage = (image: string) => {
    // Detected and default versions always have a pin. A `runtimeVersion`
    // override outside the supported lists keeps building from the mutable
    // tag (as before pinning) so existing app settings do not start failing;
    // it is left out of `baseImages` because there is no digest to record.
    const pin = findBaseImagePin(image)
    if (!pin) return image
    if (!baseImages.some((entry) => entry.image === pin.image)) baseImages.push(pin)
    return pinnedBaseImageReference(pin)
  }

  const state: RenderState = {
    framework,
    outputMode: detection.outputMode ?? 'node',
    runtimeVersion: runtimeVersionFor(framework, detection, overrides),
    port: overrides.port ?? detection.port ?? DEFAULT_PORTS[framework],
    install: overrides.install ?? detection.install,
    build: overrides.build ?? detection.build,
    start: overrides.start ?? detection.start,
    outputDir,
    packageManager: detection.packageManager,
    packageManagerVersion: detection.packageManagerVersion,
    manifestFiles: detection.manifestFiles,
    hasPublicDir: detection.hasPublicDir,
    buildArgs,
    pinnedBaseImage,
  }

  let dockerfile: string
  if (framework === 'python') dockerfile = pythonDockerfile(state)
  else if (framework === 'go') dockerfile = goDockerfile(state)
  else if (framework === 'static') dockerfile = staticDockerfile(state)
  else if (state.outputMode === 'static') dockerfile = spaDockerfile(state)
  else if (framework === 'nuxt') dockerfile = nuxtDockerfile(state)
  else if (framework === 'next') dockerfile = nextDockerfile(state)
  else if (framework === 'sveltekit') dockerfile = sveltekitDockerfile(state)
  else if (framework === 'astro' && state.outputMode === 'node')
    dockerfile = astroNodeDockerfile(state)
  else dockerfile = nodeServerDockerfile(state)

  return {
    templateId: detection.templateId ?? `${framework}@${APP_BUILD_TEMPLATE_VERSION}`,
    dockerfile,
    framework,
    port: state.port,
    outputMode: state.outputMode,
    baseImages,
  }
}
