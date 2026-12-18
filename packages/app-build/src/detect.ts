import {
  APP_BUILD_TEMPLATE_VERSION,
  type AppBuildDetection,
  type AppDetectionContext,
  type AppFramework,
  type AppOutputMode,
  type AppPackageManager,
} from './types.js'
import {
  GO_BASE_IMAGE_DEFAULT_VERSION,
  GO_BASE_IMAGE_VERSIONS,
  NODE_BASE_IMAGE_DEFAULT_VERSION,
  NODE_BASE_IMAGE_VERSIONS,
  PYTHON_BASE_IMAGE_DEFAULT_VERSION,
  PYTHON_BASE_IMAGE_VERSIONS,
} from './baseImages.js'
import { findRootFile, hasDirectory, hasRootFile, normalizeAppFiles } from './files.js'
import { validAppRelativePath } from './validate.js'

const MAX_READ_CHARS = 256 * 1024
const DEFAULT_NODE_VERSION = NODE_BASE_IMAGE_DEFAULT_VERSION
const DEFAULT_PYTHON_VERSION = PYTHON_BASE_IMAGE_DEFAULT_VERSION
const DEFAULT_GO_VERSION = GO_BASE_IMAGE_DEFAULT_VERSION
const DEFAULT_NPM_VERSION = '10'
const DEFAULT_PNPM_VERSION = '9.15.3'
const DEFAULT_YARN_VERSION = '1.22.22'

const NODE_LTS_VERSIONS = new Set<string>(NODE_BASE_IMAGE_VERSIONS)
const PYTHON_VERSIONS = new Set<string>(PYTHON_BASE_IMAGE_VERSIONS)
const GO_VERSIONS = new Set<string>(GO_BASE_IMAGE_VERSIONS)

const ALLOWED_READS = new Set([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'yarn.lock',
  '.yarnrc.yml',
  '.nvmrc',
  '.node-version',
  'requirements.txt',
  'pyproject.toml',
  'go.mod',
  'angular.json',
  'nuxt.config.ts',
  'nuxt.config.js',
  'nuxt.config.mjs',
  'nuxt.config.cjs',
  'next.config.ts',
  'next.config.js',
  'next.config.mjs',
  'next.config.cjs',
  'svelte.config.js',
  'svelte.config.ts',
  'svelte.config.mjs',
  'svelte.config.cjs',
  'astro.config.mjs',
  'astro.config.js',
  'astro.config.ts',
  'astro.config.cjs',
  'vite.config.ts',
  'vite.config.js',
  'vite.config.mjs',
  'vite.config.cjs',
])

/**
 * Files the detector may read. Callers such as API-backed previews use this to
 * refuse any other path before issuing a request.
 */
export function isAppBuildReadableFile(path: string): boolean {
  return ALLOWED_READS.has(path)
}

const CONFIG_FILES: Array<{
  readonly framework: AppFramework
  readonly names: readonly string[]
}> = [
  {
    framework: 'nuxt',
    names: ['nuxt.config.ts', 'nuxt.config.js', 'nuxt.config.mjs', 'nuxt.config.cjs'],
  },
  {
    framework: 'next',
    names: ['next.config.ts', 'next.config.js', 'next.config.mjs', 'next.config.cjs'],
  },
  {
    framework: 'sveltekit',
    names: ['svelte.config.js', 'svelte.config.ts', 'svelte.config.mjs', 'svelte.config.cjs'],
  },
  {
    framework: 'astro',
    names: ['astro.config.mjs', 'astro.config.js', 'astro.config.ts', 'astro.config.cjs'],
  },
  {
    framework: 'vite-spa',
    names: ['vite.config.ts', 'vite.config.js', 'vite.config.mjs', 'vite.config.cjs'],
  },
  { framework: 'angular', names: ['angular.json'] },
]

const NEXT_CONFIG_NAMES = CONFIG_FILES.find((entry) => entry.framework === 'next')!.names

const FRAMEWORK_DEPENDENCIES: Array<{
  readonly framework: AppFramework
  readonly packages: readonly string[]
}> = [
  { framework: 'nuxt', packages: ['nuxt'] },
  { framework: 'next', packages: ['next'] },
  { framework: 'sveltekit', packages: ['@sveltejs/kit'] },
  { framework: 'astro', packages: ['astro'] },
  { framework: 'cra', packages: ['react-scripts'] },
  { framework: 'angular', packages: ['@angular/core'] },
  { framework: 'vite-spa', packages: ['vite'] },
  {
    framework: 'node',
    packages: [
      'express',
      'fastify',
      'koa',
      '@koa/router',
      '@hapi/hapi',
      'hapi',
      '@nestjs/core',
      '@hono/node-server',
    ],
  },
]

const PYTHON_FRAMEWORK_PACKAGES = ['fastapi', 'django', 'flask'] as const

const LOCKFILES: Array<{
  readonly name: string
  readonly packageManager: AppPackageManager
}> = [
  { name: 'pnpm-lock.yaml', packageManager: 'pnpm' },
  { name: 'yarn.lock', packageManager: 'yarn' },
  { name: 'package-lock.json', packageManager: 'npm' },
  { name: 'npm-shrinkwrap.json', packageManager: 'npm' },
]

const FRAMEWORK_PORTS: Record<AppFramework, number> = {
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

const DEFAULT_OUTPUT_DIRS: Partial<Record<AppFramework, string>> = {
  nuxt: '.output',
  next: '.next',
  sveltekit: 'build',
  astro: 'dist',
  'vite-spa': 'dist',
  cra: 'build',
  angular: 'dist',
  static: '.',
}

interface PackageJson {
  readonly name?: string
  readonly packageManager?: string
  readonly engines?: Record<string, unknown>
  readonly scripts?: Record<string, unknown>
  readonly dependencies?: Record<string, unknown>
  readonly devDependencies?: Record<string, unknown>
  readonly peerDependencies?: Record<string, unknown>
}

interface PackageManagerSelection {
  readonly name: AppPackageManager
  readonly version: string | null
  readonly lockfile: string | null
  readonly yarnBerry: boolean
  readonly evidence: string[]
}

interface DetectionState {
  readonly framework: AppFramework
  readonly confidence: 'high' | 'low'
  readonly evidence: readonly string[]
  readonly packageManager: AppPackageManager | null
  readonly packageManagerVersion: string | null
  readonly runtimeVersion: string | null
  readonly install: string | null
  readonly build: string | null
  readonly start: string | null
  readonly outputDir: string | null
  readonly port: number | null
  readonly templateId: string
  readonly outputMode: AppOutputMode
  readonly lockfile: string | null
  readonly manifestFiles: readonly string[]
  readonly hasPublicDir: boolean
}

function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === 'string') out[key] = item
  }
  return out
}

function parsePackageJson(text: string | null): PackageJson | null {
  if (text === null) return null
  try {
    const value = JSON.parse(text) as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    return value as PackageJson
  } catch {
    return null
  }
}

function dependencyMap(pkg: PackageJson | null): Record<string, string> {
  if (!pkg) return {}
  return {
    ...stringRecord(pkg.peerDependencies),
    ...stringRecord(pkg.devDependencies),
    ...stringRecord(pkg.dependencies),
  }
}

function firstDependency(
  deps: Record<string, string>,
  names: readonly string[]
): { name: string; version: string } | null {
  for (const name of names) {
    if (name in deps) return { name, version: deps[name]! }
  }
  return null
}

function majorOf(value: string): number | null {
  const match = /(?:^|[^\d])(\d{1,3})(?:\.|$|\s|<|\^|~|>|=|x|\*)/.exec(value.trim())
  if (!match) return null
  const major = Number(match[1])
  return Number.isInteger(major) ? major : null
}

function parseNodeVersion(raw: string | null): string | null {
  if (raw === null) return null
  const text = raw.trim().split(/\s+/)[0] ?? ''
  if (!text || /^lts\//i.test(text) || text === '*' || text === 'node') return null
  const major = majorOf(text)
  if (major === null) return null
  const version = String(major)
  return NODE_LTS_VERSIONS.has(version) ? version : null
}

function parsePythonVersion(raw: string | null): string | null {
  if (raw === null) return null
  const match = /(\d+\.\d+)/.exec(raw)
  if (!match) return null
  return PYTHON_VERSIONS.has(match[1]!) ? match[1]! : null
}

function parseGoVersion(raw: string | null): string | null {
  if (raw === null) return null
  const match = /^\s*go\s+(\d+\.\d+)/m.exec(raw)
  if (!match) return null
  return GO_VERSIONS.has(match[1]!) ? match[1]! : null
}

/**
 * Return the normalized output directory only when it is a safe relative path
 * inside the app root. Repo-controlled values such as a newline-bearing
 * `outputPath` can otherwise break out of the generated Dockerfile line that
 * copies the build output, so anything else is rejected and the caller falls
 * back to the framework default.
 */
function validAngularOutputDir(value: string): string | null {
  let normalized = value
  while (normalized.startsWith('./')) normalized = normalized.slice(2)
  normalized = normalized.replace(/\/+$/, '')
  return validAppRelativePath(normalized) ? normalized : null
}

function parseAngularOutputDir(text: string | null): string | null {
  if (text === null) return null
  try {
    const value = JSON.parse(text) as unknown
    if (!value || typeof value !== 'object') return null
    const projects = (value as { projects?: unknown }).projects
    if (!projects || typeof projects !== 'object') return null
    for (const project of Object.values(projects as Record<string, unknown>)) {
      if (!project || typeof project !== 'object') continue
      const architect = (project as { architect?: unknown }).architect
      if (!architect || typeof architect !== 'object') continue
      const build = (architect as { build?: unknown }).build
      if (!build || typeof build !== 'object') continue
      const options = (build as { options?: unknown }).options
      if (!options || typeof options !== 'object') continue
      const outputPath = (options as { outputPath?: unknown }).outputPath
      if (typeof outputPath === 'string' && outputPath.length > 0) {
        const builder = (build as { builder?: unknown }).builder
        const applicationBuilder = typeof builder === 'string' && builder.includes('application')
        const candidate = applicationBuilder
          ? `${outputPath.replace(/\/+$/, '')}/browser`
          : outputPath
        return validAngularOutputDir(candidate)
      }
      if (outputPath && typeof outputPath === 'object') {
        const base = (outputPath as { base?: unknown }).base
        const browser = (outputPath as { browser?: unknown }).browser
        if (typeof base === 'string' && base.length > 0) {
          const normalizedBase = base.replace(/\/+$/, '')
          if (typeof browser === 'string' && browser.length > 0) {
            const browserPath = browser.replace(/^\/+|\/+$/g, '')
            return validAngularOutputDir(
              browserPath ? `${normalizedBase}/${browserPath}` : normalizedBase
            )
          }
          return validAngularOutputDir(normalizedBase)
        }
        if (typeof browser === 'string' && browser.length > 0) return validAngularOutputDir(browser)
      }
      continue
    }
  } catch {
    return null
  }
  return null
}

function commandForScript(pm: AppPackageManager, script: string): string {
  if (pm === 'npm') return `npm run ${script}`
  if (pm === 'pnpm') return `pnpm run ${script}`
  return `yarn run ${script}`
}

function installCommand(pm: AppPackageManager, lockfile: string | null, yarnBerry = false): string {
  if (pm === 'npm') return lockfile ? 'npm ci' : 'npm install'
  if (pm === 'pnpm') return lockfile ? 'pnpm install --frozen-lockfile' : 'pnpm install'
  if (!lockfile) return 'yarn install'
  return yarnBerry ? 'yarn install --immutable' : 'yarn install --frozen-lockfile'
}

function execCommand(bin: string, args: string): string {
  return `npx --no-install ${bin}${args ? ` ${args}` : ''}`
}

function frameworkBuildCommand(
  framework: AppFramework,
  pkg: PackageJson | null,
  pm: AppPackageManager
): string | null {
  const scripts = stringRecord(pkg?.scripts)
  if (scripts.build) return commandForScript(pm, 'build')
  switch (framework) {
    case 'nuxt':
      return execCommand('nuxt', 'build')
    case 'next':
      return execCommand('next', 'build')
    case 'sveltekit':
      return execCommand('vite', 'build')
    case 'astro':
      return execCommand('astro', 'build')
    case 'vite-spa':
      return execCommand('vite', 'build')
    case 'cra':
      return execCommand('react-scripts', 'build')
    case 'angular':
      return execCommand('ng', 'build')
    case 'node':
    case 'python':
    case 'go':
    case 'static':
      return null
  }
}

function frameworkStartCommand(
  framework: AppFramework,
  pkg: PackageJson | null,
  pm: AppPackageManager,
  outputDir: string | null,
  outputMode: AppOutputMode | null
): string | null {
  const scripts = stringRecord(pkg?.scripts)
  switch (framework) {
    case 'nuxt':
      return `node ${(outputDir ?? '.output').replace(/\/$/, '')}/server/index.mjs`
    case 'next':
      return outputMode === 'standalone'
        ? 'node server.js'
        : scripts.start
          ? commandForScript(pm, 'start')
          : execCommand('next', 'start')
    case 'sveltekit':
      return `node ${outputDir ?? 'build'}`
    case 'astro':
      return outputMode === 'node'
        ? `node ${(outputDir ?? 'dist').replace(/\/$/, '')}/server/entry.mjs`
        : null
    case 'node':
      return scripts.start ? commandForScript(pm, 'start') : 'node index.js'
    case 'vite-spa':
    case 'cra':
    case 'angular':
    case 'static':
    case 'python':
    case 'go':
      return null
  }
}

function nodeScriptsEvidence(
  pkg: PackageJson | null
): { framework: AppFramework; evidence: string } | null {
  const scripts = stringRecord(pkg?.scripts)
  const candidates: Array<{ framework: AppFramework; pattern: RegExp }> = [
    { framework: 'nuxt', pattern: /\bnuxt\b/ },
    { framework: 'next', pattern: /\bnext\s+(?:dev|build|start)\b/ },
    { framework: 'sveltekit', pattern: /\bsvelte-kit\b/ },
    { framework: 'astro', pattern: /\bastro\s+(?:dev|build|preview)\b/ },
    { framework: 'cra', pattern: /\breact-scripts\b/ },
    { framework: 'angular', pattern: /\bng\s+(?:serve|build)\b/ },
    { framework: 'vite-spa', pattern: /\bvite\s+(?:dev|build|preview)\b/ },
  ]
  for (const candidate of candidates) {
    for (const [name, command] of Object.entries(scripts)) {
      if (candidate.pattern.test(command)) {
        return {
          framework: candidate.framework,
          evidence: `package.json script ${name} uses ${candidate.framework} tooling`,
        }
      }
    }
  }
  const start = scripts.start ?? ''
  if (/\b(?:node|tsx|ts-node|nodemon)\b/.test(start)) {
    return { framework: 'node', evidence: 'package.json script start runs a Node server' }
  }
  return null
}

function detectPackageManager(
  files: readonly string[],
  pkg: PackageJson | null,
  yarnLockText: string | null
): PackageManagerSelection {
  const evidence: string[] = []
  const present = LOCKFILES.filter((lockfile) => hasRootFile(files, lockfile.name))
  const declared = pkg?.packageManager?.match(
    /^(npm|pnpm|yarn)@([0-9A-Za-z][0-9A-Za-z.+-]{0,127})$/
  )
  let name: AppPackageManager
  let version: string | null = null
  let lockfile: string | null = null

  const primary = present[0]
  if (primary) {
    name = primary.packageManager
    lockfile = primary.name
    evidence.push(`${primary.name} present`)
    if (present.length > 1)
      evidence.push(
        `multiple dependency lockfiles present (${present.map((item) => item.name).join(', ')}); using ${primary.name}`
      )
    if (declared && declared[1] !== primary.packageManager)
      evidence.push(
        `package.json packageManager declares ${declared[1]} but ${primary.name} is authoritative`
      )
  } else if (declared) {
    name = declared[1] as AppPackageManager
    evidence.push(`package.json packageManager declares ${pkg?.packageManager}`)
  } else {
    name = 'npm'
    evidence.push('no dependency lockfile; defaulting to npm')
  }

  if (declared && declared[1] === name) version = declared[2]!
  else if (name === 'npm') version = DEFAULT_NPM_VERSION
  else if (name === 'pnpm') version = DEFAULT_PNPM_VERSION
  else version = DEFAULT_YARN_VERSION

  const yarnBerry =
    name === 'yarn' &&
    (Boolean(yarnLockText && /^__metadata:/m.test(yarnLockText)) || (majorOf(version) ?? 1) >= 2)
  if (name === 'yarn' && lockfile)
    evidence.push(yarnBerry ? 'yarn.lock is Yarn Berry format' : 'yarn.lock is Yarn classic format')

  return { name, version, lockfile, yarnBerry, evidence }
}

/**
 * Parse a `NODE_VERSION` build argument. Returns the supported Node major it
 * selects, or `null` when the value names no supported release.
 */
export function parseNodeVersionBuildArg(raw: string): string | null {
  return parseNodeVersion(raw)
}

/** Detection inputs that come from app settings rather than repository files. */
export interface AppDetectionOptions {
  /**
   * The `NODE_VERSION` build argument. When it names a supported Node major it
   * wins over `.nvmrc`, `.node-version` and `engines.node`; callers validate it
   * first with `parseNodeVersionBuildArg`.
   */
  readonly nodeVersion?: string | null
}

function detectNodeVersion(
  pkg: PackageJson | null,
  nvmrc: string | null,
  nodeVersionFile: string | null,
  nodeVersionBuildArg: string | null
): { version: string; evidence: string } {
  const candidates: Array<{ raw: string | null; source: string }> = [
    { raw: nodeVersionBuildArg, source: 'NODE_VERSION build argument' },
    { raw: nvmrc, source: '.nvmrc' },
    { raw: nodeVersionFile, source: '.node-version' },
    {
      raw: typeof pkg?.engines?.node === 'string' ? pkg.engines.node : null,
      source: 'package.json engines.node',
    },
  ]
  for (const candidate of candidates) {
    const parsed = parseNodeVersion(candidate.raw)
    if (parsed) return { version: parsed, evidence: `${candidate.source} selects Node ${parsed}` }
  }
  return {
    version: DEFAULT_NODE_VERSION,
    evidence: `no supported Node version declared; defaulting to Node ${DEFAULT_NODE_VERSION}`,
  }
}

function detectPythonVersion(pyproject: string | null): { version: string; evidence: string } {
  if (pyproject) {
    const requires = /requires-python\s*=\s*["']([^"']+)["']/.exec(pyproject)
    const parsed = parsePythonVersion(requires?.[1] ?? null)
    if (parsed)
      return {
        version: parsed,
        evidence: `pyproject.toml requires-python ${requires?.[1]} selects Python ${parsed}`,
      }
  }
  return {
    version: DEFAULT_PYTHON_VERSION,
    evidence: `no supported Python version declared; defaulting to Python ${DEFAULT_PYTHON_VERSION}`,
  }
}

function detectGoVersion(goMod: string | null): { version: string; evidence: string } {
  const parsed = parseGoVersion(goMod)
  if (parsed) return { version: parsed, evidence: `go.mod requires Go ${parsed}` }
  return {
    version: DEFAULT_GO_VERSION,
    evidence: `no supported Go version declared; defaulting to Go ${DEFAULT_GO_VERSION}`,
  }
}

function pythonEntryModule(files: readonly string[]): string | null {
  const candidates = ['app/main.py', 'src/main.py', 'main.py', 'app.py', 'src/app.py']
  for (const candidate of candidates) {
    if (files.includes(candidate)) return candidate.replace(/\.py$/, '').replace(/\//g, '.')
  }
  return null
}

function djangoWsgiModule(files: readonly string[]): string | null {
  const wsgi = files.find((file) => /^(?:[A-Za-z_][A-Za-z0-9_]*\/)*wsgi\.py$/.test(file))
  if (!wsgi) return null
  return wsgi.replace(/\.py$/, '').replace(/\//g, '.')
}

const SAFE_GO_COMMAND_SEGMENT = /^[A-Za-z0-9._-]+$/

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

function goMainPackage(files: readonly string[]): {
  packagePath: string
  evidence: string
  uncertain: boolean
} {
  if (files.includes('main.go'))
    return { packagePath: '.', evidence: 'main.go present at the app root', uncertain: false }
  const commandMains = files.filter((file) => /^cmd\/[^/]+\/main\.go$/.test(file))
  if (commandMains.length === 1) {
    const segment = /^cmd\/([^/]+)\/main\.go$/.exec(commandMains[0]!)?.[1]
    if (segment && SAFE_GO_COMMAND_SEGMENT.test(segment)) {
      const packagePath = `./${commandMains[0]!.replace(/\/main\.go$/, '')}`
      return {
        packagePath,
        evidence: `${commandMains[0]} is the Go entry point`,
        uncertain: false,
      }
    }
  }
  return {
    packagePath: '.',
    evidence:
      commandMains.length > 1
        ? 'multiple Go command entry points; building the module root'
        : commandMains.length === 1
          ? 'unsafe Go command directory name; building the module root'
          : 'no Go main package found; building the module root',
    uncertain: true,
  }
}

function detectionFromState(state: DetectionState): AppBuildDetection {
  return {
    framework: state.framework,
    confidence: state.confidence,
    evidence: state.evidence,
    packageManager: state.packageManager,
    packageManagerVersion: state.packageManagerVersion,
    runtimeVersion: state.runtimeVersion,
    install: state.install,
    build: state.build,
    start: state.start,
    outputDir: state.outputDir,
    port: state.port,
    templateId: state.templateId,
    outputMode: state.outputMode,
    lockfile: state.lockfile,
    manifestFiles: state.manifestFiles,
    hasPublicDir: state.hasPublicDir,
  }
}

function sanitizeEvidence(entries: readonly string[]): string[] {
  const bounded = entries.map((entry) =>
    entry
      .replace(/[\0\r\n]+/g, ' ')
      .trim()
      .slice(0, 300)
  )
  return [...new Set(bounded.filter(Boolean))].slice(0, 64)
}

function sanitizeDetection(detection: AppBuildDetection): AppBuildDetection {
  return { ...detection, evidence: sanitizeEvidence(detection.evidence) }
}

function buildNodeDetection(
  framework: AppFramework,
  files: readonly string[],
  pkg: PackageJson | null,
  pm: PackageManagerSelection,
  evidence: readonly string[],
  confidence: 'high' | 'low',
  nvmrc: string | null,
  nodeVersionFile: string | null,
  nodeVersionBuildArg: string | null
): AppBuildDetection {
  const nodeVersion = detectNodeVersion(pkg, nvmrc, nodeVersionFile, nodeVersionBuildArg)
  const outputDir = DEFAULT_OUTPUT_DIRS[framework] ?? null
  let outputMode: AppOutputMode = 'node'
  if (framework === 'vite-spa' || framework === 'cra' || framework === 'angular')
    outputMode = 'static'
  if (framework === 'next') outputMode = 'server'
  if (framework === 'astro') outputMode = 'static'
  if (framework === 'node') outputMode = 'node'

  const manifestFiles = ['package.json']
  if (pm.lockfile) manifestFiles.push(pm.lockfile)
  if (pm.name === 'pnpm' && hasRootFile(files, 'pnpm-workspace.yaml'))
    manifestFiles.push('pnpm-workspace.yaml')
  if (pm.name === 'yarn' && hasRootFile(files, '.yarnrc.yml')) manifestFiles.push('.yarnrc.yml')
  if (pm.name === 'yarn' && hasDirectory(files, '.yarn')) manifestFiles.push('.yarn')

  return detectionFromState({
    framework,
    confidence,
    evidence: [...new Set([...evidence, nodeVersion.evidence, ...pm.evidence])],
    packageManager: pm.name,
    packageManagerVersion: pm.version,
    runtimeVersion: nodeVersion.version,
    install: installCommand(pm.name, pm.lockfile, pm.yarnBerry),
    build: frameworkBuildCommand(framework, pkg, pm.name),
    start: frameworkStartCommand(framework, pkg, pm.name, outputDir, outputMode),
    outputDir,
    port: FRAMEWORK_PORTS[framework],
    templateId: `${framework}@${APP_BUILD_TEMPLATE_VERSION}`,
    outputMode,
    lockfile: pm.lockfile,
    manifestFiles,
    hasPublicDir: hasDirectory(files, 'public'),
  })
}

function pythonDetection(
  framework: AppFramework,
  files: readonly string[],
  evidence: readonly string[],
  pyproject: string | null,
  flavor: (typeof PYTHON_FRAMEWORK_PACKAGES)[number] | null
): AppBuildDetection {
  const runtime = detectPythonVersion(pyproject)
  const module = pythonEntryModule(files)
  const wsgi = djangoWsgiModule(files)
  const installsProject = Boolean(pyproject && /\[(?:project|build-system)\]/.test(pyproject))
  let start = 'python main.py'
  let confidence: 'high' | 'low' = 'low'
  if (flavor === 'fastapi') {
    start = `uvicorn ${module ?? 'main'}:app --host 0.0.0.0 --port $PORT`
    confidence = module ? 'high' : 'low'
  } else if (flavor === 'django') {
    start = `gunicorn --bind 0.0.0.0:$PORT ${wsgi ?? 'config.wsgi'}:application`
    confidence = wsgi ? 'high' : 'low'
  } else if (flavor === 'flask') {
    start = `gunicorn --bind 0.0.0.0:$PORT ${module ?? 'app'}:app`
    confidence = module ? 'high' : 'low'
  } else if (module) {
    start = `python ${module.replace(/\./g, '/')}.py`
  }
  return detectionFromState({
    framework,
    confidence,
    evidence: [...new Set([...evidence, runtime.evidence])],
    packageManager: null,
    packageManagerVersion: null,
    runtimeVersion: runtime.version,
    install: null,
    build: null,
    start,
    outputDir: null,
    port: FRAMEWORK_PORTS.python,
    templateId: `python@${APP_BUILD_TEMPLATE_VERSION}`,
    outputMode: 'node',
    lockfile: null,
    manifestFiles: [
      ...(files.includes('requirements.txt') ? ['requirements.txt'] : []),
      ...(files.includes('pyproject.toml') && installsProject ? ['pyproject.toml'] : []),
    ],
    hasPublicDir: false,
  })
}

function goDetection(
  framework: AppFramework,
  files: readonly string[],
  evidence: readonly string[],
  goMod: string | null
): AppBuildDetection {
  const runtime = detectGoVersion(goMod)
  const mainPackage = goMainPackage(files)
  return detectionFromState({
    framework,
    confidence: mainPackage.uncertain ? 'low' : 'high',
    evidence: [...new Set([...evidence, runtime.evidence, mainPackage.evidence])],
    packageManager: null,
    packageManagerVersion: null,
    runtimeVersion: runtime.version,
    install: null,
    build: `go build -trimpath -ldflags="-s -w" -o /out/app ${shellQuote(mainPackage.packagePath)}`,
    start: '/app/app',
    outputDir: null,
    port: FRAMEWORK_PORTS.go,
    templateId: `go@${APP_BUILD_TEMPLATE_VERSION}`,
    outputMode: 'node',
    lockfile: null,
    manifestFiles: ['go.mod', ...(files.includes('go.sum') ? ['go.sum'] : [])],
    hasPublicDir: false,
  })
}

function staticDetection(
  framework: AppFramework,
  files: readonly string[],
  evidence: readonly string[],
  confidence: 'high' | 'low'
): AppBuildDetection {
  return detectionFromState({
    framework,
    confidence,
    evidence: [...new Set(evidence)],
    packageManager: null,
    packageManagerVersion: null,
    runtimeVersion: null,
    install: null,
    build: null,
    start: null,
    outputDir: '.',
    port: FRAMEWORK_PORTS.static,
    templateId: `static@${APP_BUILD_TEMPLATE_VERSION}`,
    outputMode: 'static',
    lockfile: null,
    manifestFiles: [],
    hasPublicDir: hasDirectory(files, 'public'),
  })
}

async function readText(
  cache: Map<string, string | null>,
  read: AppDetectionContext['read'],
  files: Set<string>,
  path: string
): Promise<string | null> {
  if (!ALLOWED_READS.has(path) || !files.has(path)) return null
  if (cache.has(path)) return cache.get(path)!
  let value: string | null = null
  try {
    const raw = await read(path)
    if (typeof raw === 'string') value = raw.slice(0, MAX_READ_CHARS)
  } catch {
    value = null
  }
  cache.set(path, value)
  return value
}

async function detectWithFrameworkOverride(
  context: AppDetectionContext,
  frameworkOverride: AppFramework | null | undefined,
  options: AppDetectionOptions = {}
): Promise<AppBuildDetection> {
  const files = normalizeAppFiles(context.files)
  const fileSet = new Set(files)
  const cache = new Map<string, string | null>()
  const readFile = (path: string) => readText(cache, context.read, fileSet, path)

  const packageText = await readFile('package.json')
  const pkg = parsePackageJson(packageText)
  const evidence: string[] = []
  if (packageText !== null && pkg === null)
    evidence.push('package.json is not valid JSON; ignoring it')

  const yarnLock = await readFile('yarn.lock')
  const pm = detectPackageManager(files, pkg, yarnLock)
  const deps = dependencyMap(pkg)
  if (frameworkOverride) evidence.push(`app settings select framework ${frameworkOverride}`)

  const depCandidate = FRAMEWORK_DEPENDENCIES.map((entry) => ({
    framework: entry.framework,
    found: firstDependency(deps, entry.packages),
  })).find((entry) => entry.found !== null)

  let detected: AppFramework | null = null
  let confidence: 'high' | 'low' = 'high'

  if (depCandidate?.found) {
    detected = depCandidate.framework
    evidence.push(
      `package.json depends on ${depCandidate.found.name}@${depCandidate.found.version}`
    )
  }

  if (!detected) {
    const config = CONFIG_FILES.find((entry) => findRootFile(files, entry.names) !== null)
    if (config) {
      const configFile = findRootFile(files, config.names)!
      detected = config.framework
      confidence = 'low'
      evidence.push(`${configFile} present; no matching package.json dependency`)
    }
  }

  if (!detected) {
    const script = nodeScriptsEvidence(pkg)
    if (script) {
      detected = script.framework
      confidence = 'low'
      evidence.push(script.evidence)
    }
  }

  if (!detected) {
    const requirements = await readFile('requirements.txt')
    const pyproject = await readFile('pyproject.toml')
    if (requirements !== null || pyproject !== null) {
      detected = 'python'
      const manifest = requirements !== null ? 'requirements.txt' : 'pyproject.toml'
      evidence.push(`${manifest} present`)
      const corpus = `${requirements ?? ''}\n${pyproject ?? ''}`.toLowerCase()
      const flavor = PYTHON_FRAMEWORK_PACKAGES.find((name) => corpus.includes(name))
      if (flavor) evidence.push(`${manifest} lists ${flavor}`)
    }
  }

  if (!detected && hasRootFile(files, 'go.mod')) {
    detected = 'go'
    evidence.push('go.mod present')
  }

  if (!detected && hasRootFile(files, 'index.html')) {
    const scripts = stringRecord(pkg?.scripts)
    if (!scripts.build) {
      detected = 'static'
      evidence.push('index.html present at the app root')
    } else {
      evidence.push('package.json has scripts.build but no supported framework was detected')
    }
  }

  if (!detected && !frameworkOverride) {
    return {
      framework: null,
      confidence: 'low',
      evidence: [...new Set(evidence)],
      packageManager: pkg ? pm.name : null,
      packageManagerVersion: pkg ? pm.version : null,
      runtimeVersion: null,
      install: null,
      build: null,
      start: null,
      outputDir: null,
      port: null,
      templateId: null,
      outputMode: null,
      lockfile: pm.lockfile,
      manifestFiles: [],
      hasPublicDir: false,
    }
  }

  const chosen: AppFramework = frameworkOverride ?? detected!
  if (frameworkOverride && frameworkOverride !== detected) {
    confidence = 'low'
    evidence.push(
      detected
        ? `detection preferred ${detected}; rendering the pinned framework instead`
        : 'no framework signal matched the pinned framework'
    )
  }

  const requirements = await readFile('requirements.txt')
  const pyproject = await readFile('pyproject.toml')
  const nvmrc = await readFile('.nvmrc')
  const nodeVersionFile = await readFile('.node-version')
  const goMod = await readFile('go.mod')

  if (chosen === 'python') {
    const corpus = `${requirements ?? ''}\n${pyproject ?? ''}`.toLowerCase()
    const flavor = PYTHON_FRAMEWORK_PACKAGES.find((name) => corpus.includes(name)) ?? null
    return pythonDetection(chosen, files, evidence, pyproject, flavor)
  }
  if (chosen === 'go') return goDetection(chosen, files, evidence, goMod)
  if (chosen === 'static') {
    const scriptedBuild = stringRecord(pkg?.scripts).build
    return staticDetection(
      chosen,
      files,
      scriptedBuild
        ? [...evidence, 'package.json scripts.build is ignored by the static template']
        : evidence,
      scriptedBuild ? 'low' : confidence
    )
  }

  const base = buildNodeDetection(
    chosen,
    files,
    pkg,
    pm,
    evidence,
    confidence,
    nvmrc,
    nodeVersionFile,
    options.nodeVersion ?? null
  )

  if (chosen === 'next') {
    const configName = findRootFile(files, NEXT_CONFIG_NAMES)
    const configText = configName ? await readFile(configName) : null
    const standalone = Boolean(configText && /output\s*:\s*['"]standalone['"]/.test(configText))
    return {
      ...base,
      evidence: [
        ...base.evidence,
        standalone
          ? `${configName} sets output: "standalone"`
          : `${configName ?? 'next.config'} does not set output: "standalone"; using next start`,
      ],
      outputMode: standalone ? 'standalone' : 'server',
      start: standalone ? 'node server.js' : base.start,
    }
  }

  if (chosen === 'sveltekit') {
    const adapter = firstDependency(deps, ['@sveltejs/adapter-node'])
    return {
      ...base,
      confidence: adapter ? base.confidence : 'low',
      outputMode: 'server',
      evidence: [
        ...base.evidence,
        adapter
          ? `package.json depends on ${adapter.name}@${adapter.version}`
          : '@sveltejs/adapter-node is missing; the build may not produce a Node server',
      ],
    }
  }

  if (chosen === 'astro') {
    const adapter = firstDependency(deps, ['@astrojs/node'])
    const nodeMode = adapter !== null
    return {
      ...base,
      outputMode: nodeMode ? 'node' : 'static',
      start: nodeMode ? `node ${base.outputDir ?? 'dist'}/server/entry.mjs` : null,
      evidence: [
        ...base.evidence,
        adapter
          ? `package.json depends on ${adapter.name}@${adapter.version}; using the Astro Node adapter`
          : 'no @astrojs/node adapter; building a static site',
      ],
    }
  }

  if (chosen === 'angular') {
    const angularJson = await readFile('angular.json')
    const outputDir = parseAngularOutputDir(angularJson)
    return {
      ...base,
      outputDir: outputDir ?? base.outputDir,
      evidence: outputDir
        ? [...base.evidence, `angular.json build outputPath is ${outputDir}`]
        : base.evidence,
    }
  }

  if (chosen === 'vite-spa' && !hasRootFile(files, 'index.html')) {
    return {
      ...base,
      confidence: 'low',
      evidence: [...base.evidence, 'no index.html at the app root; verify this is a Vite SPA'],
    }
  }

  return base
}

/**
 * Detect a framework from a relative file list and a bounded read callback.
 *
 * The function never throws for missing or malformed input: an empty result has
 * `framework: null` and the evidence gathered so far. Callers decide whether
 * "nothing detected" is an error.
 */
export async function detectApp(context: AppDetectionContext): Promise<AppBuildDetection> {
  return sanitizeDetection(await detectWithFrameworkOverride(context, null))
}

export async function detectAppWithFramework(
  context: AppDetectionContext,
  framework: AppFramework | null | undefined,
  options: AppDetectionOptions = {}
): Promise<AppBuildDetection> {
  return sanitizeDetection(await detectWithFrameworkOverride(context, framework, options))
}

/** Alias matching the detector contract name. */
export const detect = detectApp
