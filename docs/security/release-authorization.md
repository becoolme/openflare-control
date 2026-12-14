# Release authorization

Publishing a release is authorized in two layers.

1. **Repository settings (external).** The workflows reference the
   `release-publish` GitHub environment and a tag ruleset. Those settings
   live outside the source checkout; this document describes the settings
   they require. It is not evidence that the settings have been applied —
   an environment that has never been configured collects no approval.
2. **In-workflow checks (this repository).** Before any checkout, build,
   sign, or publish step runs, the release workflows verify the
   triggering actor and ref and fail closed. `scripts/test/release-authorization.test.mjs`
   pins both layers' in-repository half and executes the verification
   blocks against dummy actors and refs.

## Why both layers

A workflow file runs from the ref that triggered it, so a person who can
push a `v*` tag or dispatch a workflow from a branch could otherwise
supply a workflow revision that drops its own guards and publishes under
the genuine release-workflow Sigstore identity. The in-workflow checks
stop an honest workflow from publishing for an unauthorized actor or ref;
the settings below are what an edited workflow revision cannot remove,
because only a repository administrator can change them:

- the environment's required reviewers must approve the deployment, and
- the environment's deployment-ref policy decides which refs may deploy
  at all, and
- the tag ruleset decides who may create `v*` tags in the first place.

## Required environment settings

Create (or update) the `release-publish` environment in the repository
settings with:

- **Required reviewers:** the release actors only — the people or team
  already trusted to cut releases (repository `admin`/`maintain` role
  holders). Require at least one approval. Where at least two release
  actors exist, also enable _prevent self-review_ so the person who
  pushed the tag or dispatched the run cannot approve their own release;
  record the decision in the pull request if a single-operator setup
  keeps it disabled.
- **Deployment branches and tags:** _Selected branches and tags_, with
  exactly two rules: branch `main` and tag `v*`. Name patterns must be
  configured for branches and tags individually.
- **Administrator bypass:** turn off _Allow administrators to bypass
  configured protection rules_ for this environment, so an administrator
  token cannot skip the reviewer rule either.
- **Secrets:** `NPM_TOKEN` as an _environment_ secret on
  `release-publish`. Add it there first, then delete the
  repository-level `NPM_TOKEN` (in that order, so the credential exists
  somewhere at all times), so it is held only for jobs that pass this
  environment's protection rules. The image workflows need no
  environment secret: they publish with the per-job `GITHUB_TOKEN`.

## Required tag ruleset

Add an active **tag** ruleset targeting tags matching `v*`:

- restrict tag creation, tag updates, and tag deletion (including force
  updates) to the bypass list;
- put only the same release actors trusted as environment reviewers on
  the bypass list.

With that ruleset in place, a repository writer in general can no longer
create a `v*` tag pointing at chosen content; only a release actor can,
and that actor's tag push still waits for environment approval before
the security gate or any build runs.

## What the workflows enforce

`.github/workflows/release-images.yml`:

- The `release-authorization` job deploys to `release-publish` and runs
  before the security gate. It has read-only permissions, checks out
  nothing, and executes no code from the triggered ref.
- It accepts only a `v*` tag push, or a manual dispatch from `main` or a
  `v*` tag, and only when the triggering actor's repository role is
  `admin` or `maintain` (read through the collaborator-permission API;
  any lookup failure refuses).
- The security gate needs the authorization job, and `prepare`,
  `images`, `manifests`, and `release-assets` need it directly or
  transitively, so no publishing job can run without the approval. The
  signing jobs themselves are unchanged, which keeps their Sigstore
  certificate identity (`release-images.yml@refs/tags/<tag>`) intact.

`.github/workflows/release-npm.yml`:

- Manual dispatch only, only from `refs/heads/main`: both the security
  gate job and the publish job carry that guard, because a dispatch
  from another branch would run that branch's editable copy of both
  workflows.
- The publish job deploys to `release-publish`, verifies the dispatcher
  is an `admin`/`maintain` collaborator before checkout, checks out the
  exact validated commit (`github.sha`) rather than a moving branch,
  and re-verifies HEAD and a clean tree before publishing.
- Publication keeps pnpm's git checks enabled (no `--no-git-checks`)
  with `--access public --provenance`, so a dirty tree or a dispatch
  that does not resolve to the expected branch state fails instead of
  publishing.
- Every third-party action in the publish job is pinned to a reviewed
  full commit SHA, because those actions run before the build in the job
  that holds `NPM_TOKEN`. The token is set only on the publish command
  step, not at job level. `scripts/test/release-npm-pinning.test.mjs`
  fails if an action returns to a mutable ref or the token spreads to
  another step.

## Operator procedure

1. Apply the environment and ruleset settings above. Until the
   environment has required reviewers and the deployment-ref policy, the
   in-workflow checks are the only layer in force.
2. Cut releases as before: maintainers push `v*` tags for images, and a
   maintainer dispatches the npm workflow from `main` for the package.
3. Approve the `release-publish` deployment when prompted. A refused or
   expired approval leaves the run's publishing jobs skipped; nothing is
   signed or uploaded.
