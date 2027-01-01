# Release authorization

Publishing a release is authorized in two layers.

1. **Repository settings (external).** The workflows reference the
   `release-publish` GitHub environment and this document describes the
   tag ruleset the repository requires. Those settings live outside the
   source checkout. This document describes the settings they require;
   it is not evidence that the settings have been applied — an
   environment that has never been configured collects no approval.
2. **Reviewed workflow revisions (this repository).** A workflow
   file runs from the ref that triggered it, so the publishing workflows
   are dispatched from `main`; the npm dispatcher additionally references
   its publish logic by an immutable commit SHA. A person who can push a
   tag or dispatch from a branch cannot replace the image workflow copy,
   and a later default-branch change cannot silently replace the pinned
   npm publisher. Before any checkout, build, sign, or publish step runs,
   they verify the triggering actor and ref and fail closed.
   `scripts/test/release-authorization.test.mjs` pins both layers'
   in-repository half and executes the verification blocks against dummy
   actors and refs.

## Why this shape

A tag-triggered workflow runs the workflow revision carried by the
tagged commit. A person who can push a `v*` tag could point that tag at
a commit whose workflow copy omits the gate, and the resulting run would
build and sign under the genuine release-workflow identity. The same
applies to a manual dispatch started from a branch or tag: it runs that
ref's copy of the workflow.

Enforcement therefore sits where the tag pusher cannot change it:

- The image release workflow has no tag-push trigger. It is dispatched
  from `main` with the release tag as an input, so the running copy is
  the default-branch copy. Its authorization job verifies the tag exists
  and resolves to a commit that is on `main`, and every downstream job
  checks out that exact commit — never whatever the dispatch ref or a
  tag may later point at.
- The npm dispatcher references its publish workflow at a full commit
  SHA. The pinned copy re-checks the ref and actor and refuses non-main
  dispatches, while a later default-branch edit cannot silently change
  the publisher future dispatches execute.
- The signing identity verifiers trust is the release workflow on the
  default branch (`release-images.yml@refs/heads/main`), not a tag ref,
  so a same-named workflow file carried by a tag or branch cannot produce
  evidence the installer or updater accepts.
- The repository settings below are what an edited workflow revision
  cannot remove, because only a repository administrator can change
  them: the environment's required reviewers must approve the
  deployment, the environment's deployment-ref policy decides which refs
  may deploy at all, and the tag ruleset decides who may create or move
  `v*` tags in the first place.

## Required environment settings

Create (or update) the `release-publish` environment in the repository
settings with:

- **Required reviewers:** the release actors only — the people or team
  already trusted to cut releases (repository `admin`/`maintain` role
  holders). Require at least one approval. Where at least two release
  actors exist, also enable _prevent self-review_ so the person who
  dispatched the run cannot approve their own release; record the
  decision in the pull request if a single-operator setup keeps it
  disabled.
- **Deployment branches and tags:** _Selected branches and tags_, with
  exactly one rule: branch `main`. Both publishing paths now run from
  the default branch, so no tag deployment rule is needed; name patterns
  must be configured for branches and tags individually.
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
create or move a `v*` tag; only a release actor can. A tag push alone
publishes nothing — publication still requires dispatching the release
workflow from `main` and passing environment approval — but the ruleset
keeps tag creation and retargeting limited to release actors. For the
same reason, do not allow a tag named `main` to be created: a same-named
tag can shadow the branch if a mutable `@main` workflow reference is ever
reintroduced. The npm publisher reference must remain a full commit SHA.

## What the workflows enforce

`.github/workflows/release-images.yml` (manual dispatch only):

- There is no tag-push trigger. Dispatch from any ref other than `main`
  is refused by the authorization job; dispatch from `main` runs the
  default-branch copy of this workflow.
- The `release-authorization` job deploys to `release-publish` and runs
  before the security workflow checks out or executes any code from the
  release commit. It has read-only permissions, checks out nothing, and
  executes no code from the tagged commit. It accepts only a
  `workflow_dispatch` on `refs/heads/main` naming a `v*` tag, and only
  when the dispatching actor's repository role is `admin` or `maintain`
  (read through the collaborator-permission API; any lookup failure
  refuses).
- The same job verifies the named tag exists as a tag ref, resolves it
  to its exact commit (annotated tags dereferenced), and verifies that
  commit is on `main` (the compare API reports the commit as an ancestor
  of, or equal to, `main`; `ahead`/`diverged` refuse). It outputs that
  exact commit SHA.
- The security gate receives that SHA and tests exactly that commit, and
  `prepare`, `images`, `manifests`, `verify-multiplatform`, `digests`,
  and `release-assets` all check out that SHA and record it as the
  release revision. The security gate needs the authorization job, and
  the publishing jobs need it directly or transitively, so no chain in
  this workflow can publish without the approval.
- For a dispatch targeting the canonical `ghcr.io/becoolme` registry,
  `prepare` requires the four dispatcher-supplied base-image inputs
  (`rust_image`, `debian_image`, `docker_image`, and `buildkit_image`) to
  match the workflow's canonical digest pins exactly, and fails before any
  build or signing when they do not. Custom-registry dispatches may still
  override those inputs because they do not publish canonical release
  assets.
- After upload, `release-assets` smokes the public quickstart contract before
  the run can succeed: it verifies the signed digest record and compose hash,
  compares the extracted compose bundle with a fresh stamping of the release
  checkout, and checks that the anonymous GHCR tag resolves to the signed
  digest on every first-party image.
- Signing uses this workflow's default-branch OIDC identity
  (`release-images.yml@refs/heads/main`). The installer, updater, and
  one-line bootstrap require exactly that identity; the signed digest
  record's `# commit:` binding still ties the evidence to the exact
  tagged commit. Releases at or before the change keep their previous
  tag-ref identity, which current verifiers no longer accept: the first
  release under the new identity must be installed or upgraded manually
  with the new bootstrap instead of through a previous release's
  updater (see docs/image-pinning.md).

`.github/workflows/release-npm.yml` and
`.github/workflows/release-publish-npm.yml`:

- Manual dispatch only. The dispatcher references the publish workflow
  at the full commit SHA recorded in `.github/workflows/release-npm.yml`,
  so a later default-branch change cannot silently replace the gate and
  publish jobs that future dispatches execute. The publisher's
  same-repository reusable calls use `./...`, which GitHub resolves from
  the caller workflow's commit, so the nested security gate and release
  matrix definitions stay inside the pinned revision instead of following
  later default-branch edits.
- Both the security gate job and the publish job in that copy carry the
  `github.ref == 'refs/heads/main'` guard. A dispatch from another ref
  is refused there before checkout, and the publish job additionally
  deploys to `release-publish`, verifies the dispatcher is an
  `admin`/`maintain` collaborator, checks out the exact validated commit
  (`github.sha`) rather than a moving branch, and re-verifies HEAD and a
  clean tree before publishing.
- Publication keeps pnpm's git checks enabled (no `--no-git-checks`)
  with `--access public --provenance`, so a dirty tree or a dispatch
  that does not resolve to the expected branch state fails instead of
  publishing.
- Every third-party action in the publish job is pinned to a reviewed
  full commit SHA, because those actions run before the build in the job
  that holds `NPM_TOKEN`. The token is set only on the publish command
  step, not at job level. `scripts/test/release-npm-pinning.test.mjs`
  fails if an action or reusable-workflow reference returns to a
  mutable ref, or the token spreads to another step.

## Updating the npm publisher pin

The dispatcher pin is deliberately not self-updating. Because a commit's
SHA cannot be embedded in that same commit, changing the executable
publish workflow is a two-step update: land the workflow change first,
then move the dispatcher pin to a commit on `main` that contains it in a
second reviewed change. Until the second step lands, the previous pinned
revision continues to publish. That lag is intentional fail-closed
behavior; do not shorten it by pointing the dispatcher at `main` or
another mutable ref.

## Operator procedure

1. Apply the environment and ruleset settings above. Until the
   environment has required reviewers and the deployment-ref policy
   restricted to `main`, and the tag ruleset restricts `v*` tags to
   release actors, the default-branch workflow checks are the only
   layer in force.
2. Cut releases with `node scripts/cut-release.mjs vX.Y.Z`: it validates
   that `main` is clean, in sync, and CI-green, tags that commit, pushes
   the tag, and dispatches the Release images workflow from `main` with
   the tag input. (Pushing the tag by hand publishes nothing until the
   same dispatch is made from `main`.) For npm, a maintainer dispatches
   the npm workflow from `main`.
3. Approve the `release-publish` deployment when prompted. A refused or
   expired approval leaves the run's publishing jobs skipped; nothing is
   signed or uploaded.
