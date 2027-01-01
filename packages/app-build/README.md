# openflare-app-build

Pure framework detection and generated Dockerfiles for OpenFlare apps.

This package is the shared contract for the Apps build pipeline: the plane, the
console and build runners run the same detector and render the same versioned
Dockerfile. It performs no I/O. Callers provide a relative file list and a
bounded read callback.

## Build strategies

`planAppBuild(context, settings)` resolves exactly one strategy:

| Strategy     | When                                                                   | Behaviour                                                               |
| ------------ | ---------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `dockerfile` | The configured Dockerfile exists, or the app pins `dockerfile`.        | The build uses the repository file as-is. Detection never overrides it. |
| `generated`  | No Dockerfile and a supported framework is detected, or pinned.        | The rendered Dockerfile is returned with its template ID and evidence.  |
| none         | No Dockerfile and nothing detected, or pinned `dockerfile` is missing. | Returns a typed error listing what was checked. No silent fallback.     |

`strategy: "auto"` prefers a repository Dockerfile. Pinning `dockerfile` never
falls back to generation, and pinning `generated` never uses a repository
Dockerfile.

```ts
import { planAppBuild } from 'openflare-app-build'

const result = await planAppBuild(
  {
    files: ['package.json', 'nuxt.config.ts', 'pnpm-lock.yaml'],
    read: async (path) => (path === 'package.json' ? packageJsonText : null),
  },
  { overrides: { port: 3000 } }
)

if (result.ok && result.plan.strategy === 'generated') {
  console.log(result.plan.templateId, result.plan.detection?.evidence)
  console.log(result.plan.dockerfile)
}
```

Supported frameworks and template IDs:

`nuxt@1`, `next@1`, `sveltekit@1`, `astro@1`, `vite-spa@1`, `cra@1`,
`angular@1`, `node@1`, `python@1`, `go@1`, `static@1`.

## Detector

`detectApp({ files, read })` returns:

- `framework`, `confidence` (`high` / `low`) and ordered `evidence`;
- `packageManager`, `lockfile`, `runtimeVersion`;
- `install`, `build`, `start`, `outputDir`, `port`, `outputMode`;
- `templateId` and the manifests that must be copied before installing.

Signals are ordered: framework dependency in `package.json`, framework config
file, package scripts, language manifest, then a root `index.html`. A repository
or package name is never used. The detector only reads an allowlist of root
files (`package.json`, lockfiles, framework configs, `.nvmrc`, `.node-version`,
`requirements.txt`, `pyproject.toml`, `go.mod`) and only when that file is in
the supplied list. Reads are cached and capped at 256 KiB.

The Node version is chosen in this order: the `runtimeVersion` override (the
console's "Node.js version" field), a `NODE_VERSION` build argument, `.nvmrc`,
`.node-version`, `package.json` `engines.node`, then Node 26 (the current
Active LTS). Only majors with a pinned base image (16, 18, 20, 22, 24, 26) are
accepted from these sources; a `NODE_VERSION` build argument that names
anything else fails the plan with `OVERRIDES_INVALID`.

The same function runs in three places:

- plane previews against a Git tree (no clone);
- console/CLI before an upload;
- the build runner on the checked-out context, whose result is authoritative.

## Templates

Templates are production images, not development servers:

- SSR frameworks use multi-stage builds and run built server output.
- SPAs and static sites build, then serve from `nginx-unprivileged` with a
  small config template and SPA fallback; no `dev` or `preview` server.
- Node servers install with the detected package manager and lockfile
  (`npm ci`, `pnpm install --frozen-lockfile`, `yarn install --frozen-lockfile`).
  Node 25 and newer no longer bundle corepack, so pnpm/yarn builds on those
  majors install a pinned corepack before `corepack enable`.
- Python uses a virtualenv with `uvicorn`/`gunicorn`; Go builds a static binary
  and runs on a slim runtime.
- Images run as a non-root user, listen on `0.0.0.0:$PORT`, and never assume a
  health-check tool exists in the runtime image.
- Build arguments are declared in builder stages only; values are never baked
  into the final stage or emitted as `ENV`.
- A default `.dockerignore` is supplied only when the repository has none.

`renderAppDockerfile(detection, overrides, buildArgs)` applies app overrides
(framework, install/build/start commands, output directory, port and runtime
version) before rendering. The output is deterministic for a given input.

Every external `FROM` reference for a supported runtime is pinned as
`image:tag@sha256:<digest>` from the maintained digest map in
`src/baseImages.ts`, and the rendered plan returns those `baseImages` pins so
the build runner can record them on the build. A `runtimeVersion` override
outside that map keeps building from its tag for compatibility and is omitted
from `baseImages`; use a supported runtime version when a reproducible pinned
build is required.

## Tests

```sh
pnpm --filter openflare-app-build test
```

Unit, negative-detection and golden-file tests run without Docker. The Docker
end-to-end check builds and boots one fixture per framework:

```sh
pnpm --filter openflare-app-build test:docker
pnpm --filter openflare-app-build test:docker next nuxt
```
